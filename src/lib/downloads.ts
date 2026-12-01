import {
  Directory,
  DownloadTask,
  File,
  Paths,
  type DownloadPauseState,
  type DownloadProgress,
} from "expo-file-system";
import * as LegacyFS from "expo-file-system/legacy";
import * as MediaLibrary from "expo-media-library/legacy";
import { PermissionsAndroid, Platform } from "react-native";
import { createMutex, runPool } from "./concurrency";
import {
  canWriteToDirNative,
  copyFileToDirNative,
  listDirectoryFast,
} from "./folderStats";
import {
  extFromName,
  getSafeDownloadName,
  repairDownloadName,
} from "./downloadName";
import {
  FILE_SCHEME,
  localUriKey,
  normalizeLocalUri,
  toFileUri,
  toLocalPath,
} from "./localUri";
import {
  CloudDownloadRow,
  getCloudDocNameIndex,
  getCloudDocSizeIndex,
  getCloudDownload,
  getCloudDownloadByName,
  getCloudDownloadByUri,
  getCloudDownloads,
  getUploadedLocalMap,
  loadSettings,
  removeCloudDownload,
  removeLocalCloudLink,
  saveCloudDownload,
  updateCloudDocUrls,
} from "./db";
import { ensureVideoThumbnailForLocalFile } from "./videoThumbnail";
import { normalizeVkUrl, refreshDocUrl } from "./vk";
import { PHOTO_EXTS, VIDEO_EXTS } from "./fileKinds";

export const VK_CLOUD_DIR = "file:///storage/emulated/0/Pictures/vkCloud";
const VK_CLOUD_PATH = "/storage/emulated/0/Pictures/vkCloud";
const ALBUM_NAME = "vkCloud";
/** Сколько ждём прогресса скачивания, прежде чем считать его зависшим (S-07). */
const DOWNLOAD_IDLE_TIMEOUT_MS = 120_000;

export class DownloadCancelledError extends Error {
  constructor() {
    super("Загрузка отменена");
    this.name = "DownloadCancelledError";
  }
}

// Сериализует только поиск/создание альбома. createAssetAsync(src, album)
// не перемещает файл, поэтому Android 11+ не показывает подтверждение
// на каждый файл (B-03); мьютекс нужен лишь чтобы не создать два альбома.
const albumMutex = createMutex();

/**
 * Реестр активных загрузок по doc_key: на один документ приходится не более
 * одного сетевого полёта, даже если «Скачать» нажали повторно, пока предыдущая
 * загрузка ещё идёт в фоне (после выхода с экрана просмотра).
 */
interface DownloadEntry {
  promise: Promise<"downloaded" | "already">;
  fraction: number;
  listeners: Set<(frac: number) => void>;
  cancelFn?: (() => Promise<void>) | null;
  pauseFn?: (() => Promise<void>) | null;
  resumeFn?: (() => void) | null;
  paused: boolean;
  cancelled?: boolean;
}
const activeDownloads = new Map<string, DownloadEntry>();
const downloadProgressListeners = new Set<() => void>();
const downloadFinishListeners = new Set<(info: {
  docKey: string;
  ok: boolean;
  error?: unknown;
}) => void>();

/** Идёт ли в данный момент загрузка документа с таким doc_key. */
export function isDocDownloading(docKey: string): boolean {
  return Boolean(docKey && activeDownloads.has(docKey));
}

/** Возвращает копию карты активных скачиваний (doc_key → доля 0..1). */
export function getActiveDownloadsMap(): Map<string, number> {
  const out = new Map<string, number>();
  for (const [docKey, entry] of activeDownloads) {
    out.set(docKey, entry.fraction);
  }
  return out;
}

/** Набор doc_key, скачивание которых приостановлено пользователем. */
export function getPausedDownloadKeys(): Set<string> {
  const out = new Set<string>();
  for (const [docKey, entry] of activeDownloads) {
    if (entry.paused) out.add(docKey);
  }
  return out;
}

/** Приостановлено ли скачивание документа (кнопка «Пауза»). */
export function isDocDownloadPaused(docKey: string): boolean {
  return Boolean(docKey && activeDownloads.get(docKey)?.paused);
}

/**
 * Приостанавливает активное скачивание. Файл и полученные байты остаются на
 * месте, поэтому «Продолжить» докачивает только остаток (HTTP Range).
 * Возвращает true, если пауза действительно была запрошена.
 */
export async function pauseDocDownload(docKey: string): Promise<boolean> {
  const entry = activeDownloads.get(docKey);
  if (!entry || entry.paused || entry.cancelled || !entry.pauseFn) return false;
  try {
    await entry.pauseFn();
  } catch (error) {
    if (__DEV__) {
      console.warn("pauseDocDownload failed:", error);
    }
    return false;
  }
  // Загрузка могла успеть завершиться, пока запрашивали паузу.
  if (activeDownloads.get(docKey) !== entry || entry.cancelled) return false;
  entry.paused = true;
  for (const cb of entry.listeners) cb(entry.fraction);
  downloadProgressListeners.forEach((cb) => cb());
  return true;
}

/**
 * Продолжает приостановленное скачивание с сохранённой позиции.
 * Возвращает true, если загрузка была возобновлена.
 */
export function resumeDocDownload(docKey: string): boolean {
  const entry = activeDownloads.get(docKey);
  if (!entry || !entry.paused || entry.cancelled || !entry.resumeFn) {
    return false;
  }
  entry.paused = false;
  entry.resumeFn();
  for (const cb of entry.listeners) cb(entry.fraction);
  downloadProgressListeners.forEach((cb) => cb());
  return true;
}

/**
 * Подписывает на обновления карты активных скачиваний и на их завершение.
 * Возвращает функцию отписки.
 */
export function subscribeActiveDownloads(
  onUpdate: () => void,
  onFinish?: (info: { docKey: string; ok: boolean; error?: unknown }) => void,
): () => void {
  downloadProgressListeners.add(onUpdate);
  if (onFinish) downloadFinishListeners.add(onFinish);
  return () => {
    downloadProgressListeners.delete(onUpdate);
    if (onFinish) downloadFinishListeners.delete(onFinish);
  };
}

/** Отменяет активное скачивание документа по doc_key. */
export async function cancelDocDownload(docKey: string): Promise<void> {
  if (!docKey) return;
  const entry = activeDownloads.get(docKey);
  if (!entry) return;
  entry.cancelled = true;
  entry.paused = false;
  if (entry.cancelFn) {
    await entry.cancelFn();
  }
}

/**
 * Подписывается на прогресс активной загрузки по doc_key (если активной
 * загрузки нет — колбэк не вызывается, отписка — пустая функция).
 * Возвращает функцию отписки.
 */
export function subscribeDocDownload(
  docKey: string,
  onProgress: (frac: number) => void,
  onFinish?: (ok: boolean, errorMessage?: string) => void,
): () => void {
  if (!docKey) return () => {};
  const entry = activeDownloads.get(docKey);
  if (!entry) return () => {};
  entry.listeners.add(onProgress);
  onProgress(entry.fraction);
  if (onFinish) {
    entry.promise.then(
      () => onFinish(true),
      (error) =>
        onFinish(false, String((error as Error)?.message ?? error)),
    );
  }
  return () => {
    entry.listeners.delete(onProgress);
  };
}

/**
 * Флаги на время сессии: после первой ошибки соответствующей операции с
 * медиатекой (например, «Media library is corrupted» на MIUI) не повторяем
 * падающие вызовы на каждом файле при пакетном скачивании.
 *
 * createAssetAsync(src, album) и createAlbumAsync отслеживаются отдельно:
 * сбой createAssetAsync(src, album) НЕ должен пропускать createAlbumAsync —
 * проблема может быть только в добавлении ассета в существующий альбом.
 */
let createAssetWithAlbumFailed = false;
let createAlbumFailed = false;

function isCorruptedMediaLibraryError(error: unknown): boolean {
  const message = String((error as any)?.message ?? error ?? "");
  return /corrupted/i.test(message);
}

/** Медиа-расширения — общие для выгрузки, скачивания и просмотра. */

/** Android 13+ запрашиваем только фото и видео: аудио приложению не нужно. */
const MEDIA_GRANULAR: MediaLibrary.GranularPermission[] = ["photo", "video"];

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
  /** Регистрирует функцию паузы (null — когда загрузка завершилась). */
  registerPause?: (pauseFn: (() => Promise<void>) | null) => void;
  /** Регистрирует функцию продолжения с сохранённой позиции. */
  registerResume?: (resumeFn: (() => void) | null) => void;
  shouldCancel?: () => boolean;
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
  const uri = normalizeLocalUri(row.local_uri ?? "");
  if (!uri) return false;
  if (!uri.startsWith(FILE_SCHEME)) {
    // iOS ph:// — проверяем хотя бы наличие asset id.
    return !!row.asset_id;
  }
  // На Android запись считается скачанной в Pictures/vkCloud только если
  // файл действительно лежит внутри этой папки. Старая/битая запись с
  // local_uri вида file:///storage/emulated/0/Pictures/<fileName> (вне
  // vkCloud) не считается скачанной — иначе пользователь увидит ложную
  // зелёную иконку «Скачано в Pictures/vkCloud».
  if (!isInsideVkCloud(uri)) return false;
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
  await reconcileVkCloudDownloads();
  const rows = await getCloudDownloads();
  const keys = new Set<string>();
  const ghosts: string[] = [];

  // Проверяем, есть ли реальный доступ к хранилищу, прежде чем чистить БД:
  // без прав на Android 11+ getInfoAsync возвращает exists=false и стёр бы
  // все записи о реально существующих файлах.
  let canPurgeGhosts = true;
  if (Platform.OS === "android") {
    const [writable, mediaPerm] = await Promise.all([
      canWriteToVkCloudDir(),
      canReadMediaLibrary(),
    ]);
    canPurgeGhosts = writable || mediaPerm;
  }

  await runPool(rows, 16, async (row) => {
    const status = await localCopyStatusAsync(row);
    if (status === "present") {
      keys.add(row.doc_key);
    } else if (status === "missing" && canPurgeGhosts) {
      ghosts.push(row.doc_key);
    }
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

const RECONCILE_STAMP_RE = /_\d{8}_\d{6}(?=\.[^.]+$|$)/;
const RECONCILE_DOC_SUFFIX_RE = /_doc_?-?\d+_\d+(?=\.[^.]+$|$)/i;

function vkCloudNameCandidates(name: string): string[] {
  const out: string[] = [];
  let current = String(name ?? "").toLowerCase();
  for (let i = 0; i < 4; i++) {
    if (!out.includes(current)) out.push(current);
    const next = current
      .replace(RECONCILE_STAMP_RE, "")
      .replace(RECONCILE_DOC_SUFFIX_RE, "");
    if (next === current) break;
    current = next;
  }
  return out;
}

function readEntrySizeSync(entry: File): number | null {
  const size = (entry as unknown as { size?: unknown }).size;
  return typeof size === "number" && Number.isFinite(size) ? Math.max(0, size) : null;
}

export async function reconcileVkCloudDownloads(): Promise<void> {
  try {
    // На Android 11+ первоисточник — нативный список через java.io.File,
    // который не ломается на несуществующих папках (в отличие от
    // expo-file-system Directory.list()).
    const nativeListing = await listDirectoryFast(VK_CLOUD_PATH);
    if (nativeListing !== null) {
      if (!nativeListing.exists || !nativeListing.files.length) return;

      const existingRows = await getCloudDownloads();
      const trackedUris = new Set(
        existingRows.map((r) => localUriKey(r.local_uri)).filter(Boolean),
      );
      const trackedDocKeys = new Set(existingRows.map((r) => r.doc_key));

      const untracked = nativeListing.files.filter(
        (f) => !trackedUris.has(localUriKey(f.uri)),
      );
      if (!untracked.length) return;

      const [nameIndex, sizeIndex] = await Promise.all([
        getCloudDocNameIndex(),
        getCloudDocSizeIndex(),
      ]);
      if (!nameIndex.size && !sizeIndex.size) return;

      for (const file of untracked) {
        let size = Math.max(0, Number(file.size) || 0);
        if (size <= 0) continue;

        let match: { docKey: string; msgId: number } | undefined;
        for (const candidate of vkCloudNameCandidates(file.name)) {
          match = nameIndex.get(`${candidate}|${size}`);
          if (match) break;
        }
        if (!match) {
          match = sizeIndex.get(size) ?? undefined;
        }
        if (!match || trackedDocKeys.has(match.docKey)) continue;

        trackedDocKeys.add(match.docKey);
        await saveCloudDownload({
          doc_key: match.docKey,
          local_uri: normalizeLocalUri(file.uri),
          asset_id: null,
          file_name: file.name,
          downloaded_at: Math.floor(Date.now() / 1000),
        });
      }
      return;
    }

    // Fallback на старый путь через expo-file-system (если нативного модуля нет).
    const dir = new Directory(VK_CLOUD_DIR);
    if (!dir.exists) return;

    const entries = dir.list().filter((e): e is File => e instanceof File);
    if (!entries.length) return;

    const existingRows = await getCloudDownloads();
    const trackedUris = new Set(
      existingRows.map((r) => localUriKey(r.local_uri)).filter(Boolean),
    );
    const trackedDocKeys = new Set(existingRows.map((r) => r.doc_key));

    const untracked = entries.filter(
      (e) => !trackedUris.has(localUriKey(e.uri)),
    );
    if (!untracked.length) return;

    const [nameIndex, sizeIndex] = await Promise.all([
      getCloudDocNameIndex(),
      getCloudDocSizeIndex(),
    ]);
    if (!nameIndex.size && !sizeIndex.size) return;

    for (const file of untracked) {
      let size = readEntrySizeSync(file);
      if (size === null) {
        try {
          const info = await LegacyFS.getInfoAsync(file.uri);
          size = info.exists ? Number(info.size ?? 0) : 0;
        } catch {
          size = 0;
        }
      }
      if (size <= 0) continue;

      let match: { docKey: string; msgId: number } | undefined;
      for (const candidate of vkCloudNameCandidates(file.name)) {
        match = nameIndex.get(`${candidate}|${size}`);
        if (match) break;
      }
      if (!match) {
        match = sizeIndex.get(size) ?? undefined;
      }
      if (!match || trackedDocKeys.has(match.docKey)) continue;

      trackedDocKeys.add(match.docKey);
      await saveCloudDownload({
        doc_key: match.docKey,
        local_uri: normalizeLocalUri(file.uri),
        asset_id: null,
        file_name: file.name,
        downloaded_at: Math.floor(Date.now() / 1000),
      });
    }
  } catch (error) {
    if (__DEV__) {
      console.warn("reconcileVkCloudDownloads failed:", error);
    }
  }
}

export interface DeviceCloudCopy {
  docKey: string;
  /** Предпочтительный локальный URI (сначала vkCloud, иначе local_cloud). */
  preferredUri: string;
  /** Есть ли скачанная копия в Pictures/vkCloud. */
  inVkCloud: boolean;
  /** Локальные пути из local_cloud (DCIM/Camera, Pictures и т.д.). */
  localPaths: string[];
}

export interface DocDeviceStatus {
  onDevice: boolean;
  inVkCloud: boolean;
  localUri: string | null;
}

/**
 * Единая карта всех облачных документов, которые физически есть на устройстве:
 * либо скачаны в Pictures/vkCloud (`cloud_downloads`), либо выгружены с
 * устройства и всё ещё лежат в своей исходной папке (`local_cloud`).
 */
export async function getDeviceCloudCopies(): Promise<
  Map<string, DeviceCloudCopy>
> {
  const dlKeys = await getDownloadedDocKeys();
  const [dlRows, uploadedMap] = await Promise.all([
    getCloudDownloads(),
    getUploadedLocalMap(),
  ]);

  const map = new Map<string, DeviceCloudCopy>();
  for (const row of dlRows) {
    if (!dlKeys.has(row.doc_key)) continue;
    const uri = normalizeLocalUri(row.local_uri ?? "");
    const preferredUri = uri.startsWith(FILE_SCHEME)
      ? toFileUri(uri)
      : row.local_uri;
    map.set(row.doc_key, {
      docKey: row.doc_key,
      preferredUri,
      inVkCloud: true,
      localPaths: [],
    });
  }

  const uploadedEntries = Array.from(uploadedMap.entries());
  await runPool(uploadedEntries, 16, async ([localPath, ref]) => {
    if (!ref.docKey) return;
    const fileUri = toFileUri(localPath);
    try {
      const info = await LegacyFS.getInfoAsync(fileUri);
      if (!info.exists) return;
      if (ref.size > 0 && info.size != null && Number(info.size) !== ref.size) {
        return;
      }
      const existing = map.get(ref.docKey);
      if (existing) {
        existing.localPaths.push(fileUri);
        if (!existing.preferredUri) existing.preferredUri = fileUri;
      } else {
        map.set(ref.docKey, {
          docKey: ref.docKey,
          preferredUri: fileUri,
          inVkCloud: false,
          localPaths: [fileUri],
        });
      }
    } catch {}
  });

  return map;
}

/**
 * Статус одного документа на устройстве (для экрана просмотра `viewer.tsx`).
 */
export async function getDocDeviceStatus(
  docKey: string,
): Promise<DocDeviceStatus> {
  if (!docKey) return { onDevice: false, inVkCloud: false, localUri: null };

  const dlRow = await getCloudDownload(docKey);
  if (dlRow && (await localCopyExistsAsync(dlRow))) {
    const uri = normalizeLocalUri(dlRow.local_uri ?? "");
    return {
      onDevice: true,
      inVkCloud: true,
      localUri: uri.startsWith(FILE_SCHEME) ? toFileUri(uri) : dlRow.local_uri,
    };
  }

  const uploadedMap = await getUploadedLocalMap();
  for (const [localPath, ref] of uploadedMap) {
    if (ref.docKey !== docKey) continue;
    const fileUri = toFileUri(localPath);
    try {
      const info = await LegacyFS.getInfoAsync(fileUri);
      if (!info.exists) continue;
      if (ref.size > 0 && info.size != null && Number(info.size) !== ref.size) {
        continue;
      }
      return {
        onDevice: true,
        inVkCloud: false,
        localUri: fileUri,
      };
    } catch {}
  }

  return { onDevice: false, inVkCloud: false, localUri: null };
}

/**
 * Удаляет ВСЕ локальные копии указанных doc_key с устройства:
 * и скачанные в Pictures/vkCloud (`cloud_downloads`), и исходные файлы
 * из папок устройства (`local_cloud`, например Pictures/DCIM).
 */
export async function deleteCloudDocsFromDevice(
  docKeys: string[],
): Promise<{ deleted: number; failed: number }> {
  const uniqueKeys = Array.from(new Set(docKeys.filter(Boolean)));
  if (!uniqueKeys.length) return { deleted: 0, failed: 0 };

  const before = await getDeviceCloudCopies();
  const keySet = new Set(uniqueKeys);

  // 1. Удаляем копии из Pictures/vkCloud (cloud_downloads)
  const dlTargets: DeleteDownloadTarget[] = [];
  for (const key of uniqueKeys) {
    const copy = before.get(key);
    if (copy?.inVkCloud) dlTargets.push({ docKey: key });
  }
  if (dlTargets.length) {
    await deleteDownloaded(dlTargets);
  }

  // 2. Удаляем исходные локальные файлы из local_cloud (Pictures, DCIM и т.д.)
  const uploadedMap = await getUploadedLocalMap();
  const localPaths: string[] = [];
  for (const [localPath, ref] of uploadedMap) {
    if (keySet.has(ref.docKey)) {
      localPaths.push(toFileUri(localPath));
    }
  }
  if (localPaths.length) {
    await deleteLocalMediaFiles(localPaths);
    for (const path of localPaths) {
      try {
        if (!(await fileExistsAsync(path))) {
          await removeLocalCloudLink(path);
        }
      } catch {}
    }
  }

  // 3. Честный итог по факту отсутствия копий
  const after = await getDeviceCloudCopies();
  let deleted = 0;
  let failed = 0;
  for (const key of uniqueKeys) {
    if (!before.has(key)) continue;
    if (after.has(key)) failed++;
    else deleted++;
  }
  return { deleted, failed };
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
  const uri = normalizeLocalUri(row.local_uri ?? "");
  if (!uri) return "missing";
  if (!uri.startsWith(FILE_SCHEME)) {
    return row.asset_id ? "present" : "missing";
  }
  // Локальная копия считается лежащей в vkCloud только если путь внутри
  // Pictures/vkCloud. Запись с local_uri вне папки — устаревшая/битая:
  // считаем отсутствующей, чтобы файл можно было скачать заново в правильную
  // папку (и не показывать ложную зелёную иконку).
  if (!isInsideVkCloud(uri)) return "missing";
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
  if (own?.file_name) {
    // Старые версии могли сохранить имя без расширения — MediaStore такое
    // отклоняет, поэтому пересобираем имя из названия/типа документа.
    return repairDownloadName(own.file_name, base);
  }

  const owner = await getCloudDownloadByName(base);
  if (!owner || owner.doc_key === docKey) return base;

  return withDocSuffix(base, docKey);
}

/**
 * Разрешения на сохранение в галерею/общую память с учётом версии Android.
 * Android 7–9 требует READ+WRITE_EXTERNAL_STORAGE, Android 10 — доступ к
 * медиатеке, Android 13+ — READ_MEDIA_IMAGES/VIDEO (возможен частичный доступ).
 */
export async function ensureDownloadPermission(): Promise<boolean> {
  try {
    if (Platform.OS !== "android") {
      const perm = await MediaLibrary.getPermissionsAsync(false, MEDIA_GRANULAR);
      if (perm.granted || perm.accessPrivileges === "limited") return true;
      const req = await MediaLibrary.requestPermissionsAsync(
        false,
        MEDIA_GRANULAR,
      );
      return req.granted || req.accessPrivileges === "limited";
    }

    const api = Number(Platform.Version) || 0;

    if (api >= 33) {
      // Android 13–15+: только фото/видео, аудио приложению не нужно.
      // На Android 14+ пользователь может выбрать «Избранные» — limited
      // достаточно для записи собственных файлов.
      const perm = await MediaLibrary.getPermissionsAsync(
        false,
        MEDIA_GRANULAR,
      );
      if (perm.granted || perm.accessPrivileges === "limited") return true;
      const req = await MediaLibrary.requestPermissionsAsync(
        false,
        MEDIA_GRANULAR,
      );
      if (req.granted || req.accessPrivileges === "limited") return true;
      // «Доступ ко всем файлам» (MANAGE_EXTERNAL_STORAGE) тоже позволяет
      // сохранить файл: ниже сработает прямая запись/fallback.
      return canWriteToVkCloudDir();
    }

    if (api >= 29) {
      // Android 10–12: MediaStore пишет без WRITE, достаточно доступа к медиа.
      // granularPermissions на этих версиях игнорируется, но не запрашивает
      // лишнее аудио на Android 13+.
      const perm = await MediaLibrary.getPermissionsAsync(
        false,
        MEDIA_GRANULAR,
      );
      if (perm.granted || perm.accessPrivileges === "limited") return true;
      const req = await MediaLibrary.requestPermissionsAsync(
        false,
        MEDIA_GRANULAR,
      );
      if (req.granted || req.accessPrivileges === "limited") return true;
      return canWriteToVkCloudDir();
    }

    // Android 7–9: запись в общую память невозможна без WRITE (+READ для
    // индексации файла в MediaStore).
    const read = await PermissionsAndroid.check(
      PermissionsAndroid.PERMISSIONS.READ_EXTERNAL_STORAGE,
    );
    const write = await PermissionsAndroid.check(
      PermissionsAndroid.PERMISSIONS.WRITE_EXTERNAL_STORAGE,
    );
    if (read && write) return true;

    const res = await PermissionsAndroid.requestMultiple([
      PermissionsAndroid.PERMISSIONS.READ_EXTERNAL_STORAGE,
      PermissionsAndroid.PERMISSIONS.WRITE_EXTERNAL_STORAGE,
    ]);
    const granted =
      res[PermissionsAndroid.PERMISSIONS.READ_EXTERNAL_STORAGE] ===
        PermissionsAndroid.RESULTS.GRANTED &&
      res[PermissionsAndroid.PERMISSIONS.WRITE_EXTERNAL_STORAGE] ===
        PermissionsAndroid.RESULTS.GRANTED;
    return granted || canWriteToVkCloudDir();
  } catch (error) {
    if (__DEV__) {
      console.warn("ensureDownloadPermission failed:", error);
    }
    return false;
  }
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
 * Проверка и запрос WRITE на Android 7–9/10 (на 11+ доступ проверяется записью).
 */
async function ensureLegacyStorageWrite(): Promise<boolean> {
  if (Platform.OS !== "android") return false;
  const api = Number(Platform.Version) || 0;
  if (api >= 30) return true;
  try {
    const granted = await PermissionsAndroid.check(
      PermissionsAndroid.PERMISSIONS.WRITE_EXTERNAL_STORAGE,
    );
    if (granted) return true;
    const res = await PermissionsAndroid.request(
      PermissionsAndroid.PERMISSIONS.WRITE_EXTERNAL_STORAGE,
    );
    return res === PermissionsAndroid.RESULTS.GRANTED;
  } catch {
    return false;
  }
}

let vkCloudWritable = false;

/**
 * Реальная запись в Pictures/vkCloud: на Android 11+ обычный WRITE не даёт
 * доступа к чужой папке, поэтому проверяем именно создание файла. Успех
 * кешируем, отказ — нет (пользователь мог только что выдать «Все файлы»).
 */
export async function canWriteToVkCloudDir(force = false): Promise<boolean> {
  if (!force && vkCloudWritable) return true;
  if (Platform.OS !== "android") return false;
  if (!(await ensureLegacyStorageWrite())) return false;

  // На Android 11+ первоисточник истины — нативная запись через java.io.File,
  // которая не ломается на несуществующих папках/файлах (в отличие от
  // expo-file-system Directory/File).
  const nativeWritable = await canWriteToDirNative(VK_CLOUD_DIR);
  if (nativeWritable !== null) {
    vkCloudWritable = nativeWritable;
    return nativeWritable;
  }

  // Fallback на старый путь через expo-file-system (если нативного модуля нет).
  try {
    const dir = new Directory(VK_CLOUD_DIR);
    if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
    const probe = new File(dir, `.write_probe_${Date.now()}.tmp`);
    probe.create({ overwrite: true });
    try {
      probe.delete();
    } catch {}
    vkCloudWritable = true;
    return true;
  } catch (error) {
    // Разрешение могли отозвать или хранилище стало недоступно — больше не
    // считаем каталог гарантированно записываемым.
    vkCloudWritable = false;
    if (__DEV__) {
      console.warn("canWriteToVkCloudDir failed:", error);
    }
    return false;
  }
}

/** Копирует временный файл в Pictures/vkCloud под финальным именем. */
async function copyToVkCloud(
  srcUri: string,
  fileName: string,
): Promise<string | null> {
  if (!(await canWriteToVkCloudDir())) return null;
  try {
    // На Android 11+ первоисточник истины — нативное копирование через
    // java.io.File, которое не ломается на несуществующих папках/файлах.
    const nativeDest = await copyFileToDirNative(
      srcUri,
      VK_CLOUD_PATH,
      fileName,
    );
    if (nativeDest !== null) return nativeDest;

    // Fallback на старый путь через expo-file-system (если нативного модуля нет).
    const dir = new Directory(VK_CLOUD_DIR);
    dir.create({ intermediates: true, idempotent: true });
    const dest = new File(dir, fileName);
    if (dest.exists) dest.delete();
    await new File(srcUri).copy(dest);
    if (!dest.exists) return null;
    return normalizeLocalUri(dest.uri);
  } catch (error) {
    if (__DEV__) {
      console.warn("copyToVkCloud failed:", error);
    }
    return null;
  }
}

function savedFromAsset(
  asset: MediaLibrary.Asset,
  safeName: string,
): { assetId: string | null; localUri: string; fileName: string } {
  return {
    assetId: asset.id ?? null,
    localUri: asset.uri ? normalizeLocalUri(asset.uri) : "",
    fileName: asset.filename || safeName,
  };
}

/** Ищет ассет в альбоме; ошибки доступа не должны ломать скачивание. */
async function findAlbumAsset(
  album: MediaLibrary.Album,
  safeName: string,
): Promise<MediaLibrary.Asset | null> {
  try {
    const page = await MediaLibrary.getAssetsAsync({
      album,
      first: 100,
      mediaType: ["photo", "video"],
      sortBy: "creationTime",
    });
    const target = safeName.toLowerCase();
    return (
      (page.assets ?? [])
        .filter((a) => (a.filename ?? "").toLowerCase() === target)
        .sort((a, b) => b.creationTime - a.creationTime)[0] ?? null
    );
  } catch (error) {
    if (__DEV__) {
      console.warn("findAlbumAsset failed:", error);
    }
    return null;
  }
}

/**
 * Пытается сохранить медиа через MediaLibrary так, чтобы итоговый файл
 * гарантированно лежал внутри Pictures/vkCloud. Возвращает null, если
 * гарантировать это не удалось — вызывающий код должен fallback-ироваться
 * на прямую запись (copyToVkCloud) или выбросить ошибку.
 *
 * Никогда не возвращаем ассет, созданный без альбома: такой файл попадает
 * в корень Pictures/ (или DCIM) мимо папки vkCloud.
 */
async function trySaveToAlbum(
  srcUri: string,
  safeName: string,
): Promise<{ assetId: string | null; localUri: string; fileName: string } | null> {
  let album: MediaLibrary.Album | null = null;
  try {
    album = await MediaLibrary.getAlbumAsync(ALBUM_NAME);
  } catch (error) {
    if (__DEV__) {
      console.warn("getAlbumAsync failed:", error);
    }
    album = null;
  }

  const acceptAsset = async (
    asset: MediaLibrary.Asset,
  ): Promise<{ assetId: string | null; localUri: string; fileName: string } | null> => {
    const localUri = normalizeLocalUri(asset.uri);
    // Android (file://): файл обязан лежать внутри Pictures/vkCloud.
    // iOS (ph://) и прочие не-file URI медиатека размещает сама — принимаем
    // без проверки папки, чтобы не сломать iOS.
    const inVkCloud = !localUri.startsWith(FILE_SCHEME) || isInsideVkCloud(localUri);
    if (inVkCloud) {
      return savedFromAsset(asset, safeName);
    }
    // Файл сохранился не в Pictures/vkCloud — не принимаем такой результат
    // и удаляем лишний ассет, чтобы не оставить копию мимо папки.
    if (asset.id) {
      try {
        await MediaLibrary.deleteAssetsAsync([asset.id]);
      } catch {}
    }
    return null;
  };

  // 1. Создать ассет прямо в существующем альбоме vkCloud.
  if (album && !createAssetWithAlbumFailed) {
    try {
      const asset = await MediaLibrary.createAssetAsync(srcUri, album);
      if (asset?.uri) {
        const accepted = await acceptAsset(asset);
        if (accepted) return accepted;
      }
    } catch (error) {
      if (__DEV__) {
        console.warn("createAssetAsync(album) failed:", error);
      }
      if (isCorruptedMediaLibraryError(error)) {
        createAssetWithAlbumFailed = true;
      }
    }
  }

  // 2. Создать альбом с файлом внутри. Не пропускаем, если проблема была
  //    только в createAssetAsync(srcUri, album); пропускаем только когда
  //    сам createAlbumAsync уже падал с «corrupted».
  if (!createAlbumFailed) {
    try {
      // Альбом создаётся сразу с файлом внутри — без отдельного перемещения.
      const created = await MediaLibrary.createAlbumAsync(
        ALBUM_NAME,
        undefined,
        false,
        srcUri,
      );
      const asset = await findAlbumAsset(created, safeName);
      if (asset?.uri) {
        const accepted = await acceptAsset(asset);
        if (accepted) return accepted;
      }
    } catch (error) {
      if (__DEV__) {
        console.warn("createAlbumAsync failed:", error);
      }
      if (isCorruptedMediaLibraryError(error)) {
        createAlbumFailed = true;
      }
    }
  }

  return null;
}

/**
 * Кладёт медиа в Pictures/vkCloud без перемещения между альбомами (B-03).
 * На Android 11+ move/addAssetsToAlbum требует подтверждения пользователя
 * на КАЖДЫЙ файл, поэтому используем createAssetAsync(src, album) и
 * createAlbumAsync(name, undefined, false, srcUri).
 *
 * Гарантирует, что итоговый localUri лежит внутри VK_CLOUD_PATH:
 * createAssetAsync(srcUri) без альбома больше не используется как успешный
 * результат — такой файл попал бы в корень Pictures/ мимо папки vkCloud.
 * Если медиатека не смогла разместить файл в Pictures/vkCloud, fallback —
 * прямая запись copyToVkCloud; если и она недоступна — выбрасываем ошибку,
 * не сохраняя путь вне папки.
 */
async function saveMediaToAlbum(
  srcUri: string,
  safeName: string,
): Promise<{ assetId: string | null; localUri: string; fileName: string }> {
  const viaLibrary = await trySaveToAlbum(srcUri, safeName);
  if (viaLibrary?.localUri) return viaLibrary;

  // Android 7–9 индексирует новый файл в MediaStore не мгновенно, поэтому
  // после успешного createAlbumAsync файл может ещё не попадать в
  // getAssetsAsync. Проверяем сам путь в Pictures/vkCloud с небольшой паузой.
  // File(dir, name) кодирует пробелы/кириллицу так же, как Directory.list().
  const guessUri = new File(new Directory(VK_CLOUD_DIR), safeName).uri;
  if (await waitForLocalFile(guessUri, 800)) {
    return {
      assetId: viaLibrary?.assetId ?? null,
      localUri: normalizeLocalUri(guessUri),
      fileName: safeName,
    };
  }

  const copied = await copyToVkCloud(srcUri, safeName);
  if (copied) {
    return {
      assetId: viaLibrary?.assetId ?? null,
      localUri: copied,
      fileName: safeName,
    };
  }

  throw new Error(
    "Не удалось сохранить файл в Pictures/vkCloud. Выдайте разрешение «Доступ ко всем файлам» в настройках Android и повторите скачивание.",
  );
}



async function runDownloadDocToVkCloud(
  url: string,
  title: string,
  ext?: string,
  options: DownloadDocOptions = {},
): Promise<"downloaded" | "already"> {
  const {
    docKey,
    onProgress,
    registerCancel,
    registerPause,
    registerResume,
    refreshUrl,
  } = options;

  // Старые записи в SQLite могли сохранить http:// — на Android это
  // блокируется, поэтому нормализуем перед скачиванием (B-15).
  const safeUrl = normalizeVkUrl(url);

  const cleanExt = (ext || "").replace(/[^a-z0-9]/gi, "").toLowerCase();
  let fileName = await resolveDownloadName(docKey, title, ext);
  // Расширение могло прийти не в ext, а только в названии/сохранённом имени.
  // Без этого HEIC/MKV и т. п. уходили в ветку «не-медиа» и не попадали в
  // галерею (и, хуже, createAssetAsync вызывался без расширения).
  const effectiveExt =
    cleanExt || extFromName(fileName) || extFromName(title);
  const isMedia = PHOTO_EXTS.has(effectiveExt) || VIDEO_EXTS.has(effectiveExt);

  // Не-медиа нельзя отдать MediaStore, поэтому запись идёт напрямую в
  // Pictures/vkCloud. Проверяем доступ до скачивания, чтобы показать
  // понятную ошибку, а не сырое исключение файловой системы.
  if (!isMedia && !(await canWriteToVkCloudDir())) {
    throw new Error(
      Platform.OS === "android" && Number(Platform.Version) >= 30
        ? "Нет доступа к папке Pictures/vkCloud. Выдайте разрешение «Доступ ко всем файлам» в настройках Android и повторите скачивание."
        : "Нет доступа к памяти устройства. Разрешите запись в настройках приложения и повторите скачивание.",
    );
  }

  // Проверка занятости имени через LegacyFS (без new Directory.create,
  // который на Android 11+ может падать без MANAGE_EXTERNAL_STORAGE).
  if (!isMedia) {
    const taken = await getCloudDownloadByName(fileName);
    const existingUri = `file://${VK_CLOUD_PATH}/${fileName}`;
    let nameBusy = taken && taken.doc_key !== docKey;
    if (!nameBusy) {
      try {
        const info = await LegacyFS.getInfoAsync(existingUri);
        nameBusy = info.exists;
      } catch {
        nameBusy = false;
      }
    }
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

  const runDownload = async (initialLink: string): Promise<File> => {
    let link = initialLink;
    let task: DownloadTask | null = null;
    let resumeState: DownloadPauseState | null = null;
    let paused = false;
    let cancelled = false;
    let finished = false;
    let timeoutError: Error | null = null;
    let wakeFromPause: (() => void) | null = null;
    // «Продолжить» нажали раньше, чем цикл успел сохранить resumeData.
    let resumeRequested = false;
    // Свежую ссылку запрашиваем не больше одного раза за попытку загрузки.
    let refreshedLink = false;

    // Watchdog (S-07): 60 с без прогресса и без завершения — загрузка
    // считается зависшей, отменяется и отклоняется с понятной ошибкой.
    let idleTimer: ReturnType<typeof setTimeout> | null = null;

    const stopWatchdog = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };
    const armWatchdog = () => {
      // Поздний прогресс после завершения/отмены/паузы не должен оживлять таймер.
      if (finished || paused) return;
      stopWatchdog();
      idleTimer = setTimeout(() => {
        idleTimer = null;
        timeoutError = new Error(
          "Таймаут скачивания файла: нет прогресса 120 секунд",
        );
        try {
          task?.cancel();
        } catch {}
        // Если цикл ждёт «Продолжить», разбудить его, чтобы он увидел ошибку.
        wakeFromPause?.();
        wakeFromPause = null;
      }, DOWNLOAD_IDLE_TIMEOUT_MS);
    };

    const releaseTask = () => {
      const current = task;
      task = null;
      try {
        current?.release();
      } catch {}
    };

    /**
     * Пауза: DownloadTask сохраняет уже записанные байты и resumeData.
     * После `pauseAsync()` незавершённый `downloadAsync()` резолвится null,
     * цикл ниже сохраняет `savable()` и ждёт «Продолжить».
     */
    const pause = async () => {
      if (paused || !task || task.state !== "active") return;
      paused = true;
      stopWatchdog();
      try {
        await task.pauseAsync();
      } catch (error) {
        // Загрузка могла успеть завершиться/упасть — пауза уже не нужна.
        paused = false;
        armWatchdog();
        if (__DEV__) {
          console.warn("download pause failed:", error);
        }
      }
    };

    const resume = () => {
      if (!paused) return;
      paused = false;
      resumeRequested = true;
      wakeFromPause?.();
      wakeFromPause = null;
      armWatchdog();
    };

    // Отмена по кнопке «Стоп» гасит и таймер, и саму загрузку, поэтому
    // незавершённый промис отклоняется сразу (S-07).
    const cancel = async () => {
      cancelled = true;
      finished = true;
      stopWatchdog();
      wakeFromPause?.();
      wakeFromPause = null;
      try {
        task?.cancel();
      } catch {}
    };
    registerCancel?.(cancel);
    registerPause?.(pause);
    registerResume?.(resume);

    const onTaskProgress = (p: DownloadProgress) => {
      if (finished) return;
      armWatchdog();
      if (onProgress && p.totalBytes > 0) {
        onProgress(Math.min(1, p.bytesWritten / p.totalBytes));
      }
    };

    try {
      while (!cancelled) {
        if (timeoutError) throw timeoutError;

        const stateToResume: DownloadPauseState | null = resumeState;
        resumeState = null;

        if (stateToResume?.resumeData) {
          // Продолжаем с сохранённого смещения (HTTP Range). URL мог
          // протухнуть — подставляем актуальный, байты те же.
          task = DownloadTask.fromSavable(
            { ...stateToResume, url: link },
            { onProgress: onTaskProgress },
          );
        } else {
          // Начинаем с нуля: недокачанный файл от прошлой попытки не нужен.
          try {
            if (tmpFile.exists) tmpFile.delete();
          } catch {}
          task = new DownloadTask(link, tmpFile, {
            onProgress: onTaskProgress,
          });
        }

        armWatchdog();
        let file: File | null = null;
        try {
          file = stateToResume
            ? await task.resumeAsync()
            : await task.downloadAsync();
        } catch (error) {
          if (cancelled) throw new DownloadCancelledError();
          if (timeoutError) throw timeoutError;
          const status = extractHttpStatus(error);
          // Ссылка документа протухла — освежаем и повторяем один раз (B-06).
          if (
            (status === 403 || status === 404) &&
            refreshUrl &&
            !refreshedLink
          ) {
            refreshedLink = true;
            const freshUrl = await refreshUrl();
            if (freshUrl && freshUrl !== link) {
              link = freshUrl;
              resumeState = stateToResume;
              releaseTask();
              continue;
            }
          }
          throw error;
        }

        if (file) {
          finished = true;
          stopWatchdog();
          releaseTask();
          return file;
        }

        // null => загрузка приостановлена. Сохраняем позицию и ждём
        // «Продолжить», не удаляя уже скачанный файл.
        paused = true;
        stopWatchdog();
        try {
          resumeState = task.savable();
        } catch {
          resumeState = null;
        }
        releaseTask();
        if (!resumeState?.resumeData) {
          // Пауза до первого байта: продолжать нечего, начнём заново.
          resumeState = null;
          try {
            if (tmpFile.exists) tmpFile.delete();
          } catch {}
        }
        if (resumeRequested) {
          // «Продолжить» нажали до того, как цикл дошёл до ожидания.
          resumeRequested = false;
          paused = false;
        } else {
          await new Promise<void>((resolve) => {
            wakeFromPause = resolve;
          });
          wakeFromPause = null;
        }
        if (cancelled) throw new DownloadCancelledError();
        if (timeoutError) throw timeoutError;
      }
      throw new DownloadCancelledError();
    } finally {
      finished = true;
      stopWatchdog();
      registerPause?.(null);
      registerResume?.(null);
      releaseTask();
    }
  };

  try {
    const downloaded = await runDownload(safeUrl);

    if (options.shouldCancel?.()) throw new DownloadCancelledError();

    let saved: { assetId: string | null; localUri: string; fileName: string };
    if (isMedia) {
      // Ещё раз проверяем перед записи в альбом: пока ждали мьютекс, копия
      // могла успеть скачаться параллельным вызовом (B-02).
      if (docKey && (await isDocDownloaded(docKey))) return "already";
      saved = await albumMutex.runExclusive(() =>
        saveMediaToAlbum(downloaded.uri, fileName),
      );
    } else {
      // Не-медиа (архив, PDF и т. п.): MediaLibrary умеет только фото/видео,
      // поэтому копируем файл в Pictures/vkCloud под точным именем.
      // Именно копирование, а не move: tmpDir лежит во внутреннем кэше, а
      // VK_CLOUD_DIR — на внешней памяти, перенос между разделами падает
      // с EXDEV (B-18).
      // Ещё раз проверяем перед копированием: копия могла появиться параллельно.
      if (docKey && (await isDocDownloaded(docKey))) return "already";
      if (!(await canWriteToVkCloudDir())) {
        throw new Error(
          Platform.OS === "android" && Number(Platform.Version) >= 30
            ? "Нет доступа к папке Pictures/vkCloud. Выдайте разрешение «Доступ ко всем файлам» в настройках Android и повторите скачивание."
            : "Нет доступа к памяти устройства. Разрешите запись в настройках приложения и повторите скачивание.",
        );
      }
      // На Android 11+ первоисточник истины — нативное копирование через
      // java.io.File, которое не ломается на несуществующих папках/файлах.
      const nativeSaved = await copyFileToDirNative(
        downloaded.uri,
        VK_CLOUD_PATH,
        fileName,
      );
      if (nativeSaved !== null) {
        saved = {
          assetId: null,
          localUri: normalizeLocalUri(nativeSaved),
          fileName,
        };
      } else {
        // Fallback на старый путь через expo-file-system (если нативного модуля нет).
        const dir = new Directory(VK_CLOUD_DIR);
        dir.create({ intermediates: true, idempotent: true });
        const destFile = new File(dir, fileName);
        try {
          if (destFile.exists) destFile.delete();
        } catch {}
        // copy() асинхронный: без await проверка ниже видит ещё не созданный файл.
        await downloaded.copy(destFile);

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
        saved = {
          assetId: null,
          localUri: normalizeLocalUri(destFile.uri),
          fileName,
        };
      }
    }

    // Пустой local_uri сделал бы запись «скачано» призраком: файл на месте,
    // но приложение считает копию потерянной. Лучше явная ошибка.
    if (!saved.localUri) {
      throw new Error("Не удалось определить локальный путь сохранённого файла");
    }
    // Имя из MediaStore тоже обязано иметь расширение — иначе следующее
    // скачивание снова упадёт на createAssetAsync.
    if (!extFromName(saved.fileName) && extFromName(fileName)) {
      saved.fileName = fileName;
    }

    if (docKey) {
      try {
        await saveCloudDownload({
          doc_key: docKey,
          local_uri: normalizeLocalUri(saved.localUri),
          asset_id: saved.assetId,
          file_name: saved.fileName,
          downloaded_at: Math.floor(Date.now() / 1000),
        });
      } catch (e) {
        if (__DEV__) {
          console.warn("saveCloudDownload failed:", e);
        }
      }
      if (VIDEO_EXTS.has(effectiveExt)) {
        void ensureVideoThumbnailForLocalFile(saved.localUri, docKey);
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

/**
 * Скачивание документа облака с дедупликацией по doc_key: на один документ
 * один активный сетевой полёт. Повторный вызов пока загрузка идёт
 * подписывается на уже выполняющийся промис, а не запускает новый.
 */
export async function downloadDocToVkCloud(
  url: string,
  title: string,
  ext?: string,
  options: DownloadDocOptions = {},
): Promise<"downloaded" | "already"> {
  const { docKey, onProgress } = options;

  // Уже скачан — отдаём сразу, не создаём новую загрузку.
  if (docKey && (await isDocDownloaded(docKey))) return "already";

  // Дедупликация: на один doc_key — один активный сетевой полёт.
  // Повторный вызов подписывается на уже выполняющийся промис.
  if (docKey) {
    const existing = activeDownloads.get(docKey);
    if (existing) {
      if (onProgress) existing.listeners.add(onProgress);
      return existing.promise;
    }
  }

  const entry: DownloadEntry = {
    promise: null as unknown as Promise<"downloaded" | "already">,
    fraction: 0,
    listeners: new Set(onProgress ? [onProgress] : []),
    paused: false,
    cancelled: false,
  };

  let lastDownloadProgressNotify = 0;
  const wrappedProgress = (frac: number) => {
    entry.fraction = frac;
    for (const cb of entry.listeners) cb(frac);
    // Троттлим глобальные уведомления, чтобы не спамить ререндерами сетки
    // на каждый тик прогресса скачивания.
    const now = Date.now();
    if (frac === 1 || now - lastDownloadProgressNotify >= 150) {
      lastDownloadProgressNotify = now;
      downloadProgressListeners.forEach((cb) => cb());
    }
  };

  // Кладем в activeDownloads напрямую результат runDownloadDocToVkCloud
  // (без обертки в new Promise): при отказе без второго подписчика не
  // получится Unhandled Promise Rejection — вызывающий код awaitит этот
  // промис, а обработка ниже гарантирует очистку реестра после любого исхода.
  let downloadError: unknown = null;
  const entryPromise = runDownloadDocToVkCloud(url, title, ext, {
    ...options,
    onProgress: wrappedProgress,
    shouldCancel: () => Boolean(entry.cancelled),
    registerCancel: (fn) => {
      entry.cancelFn = fn;
      options.registerCancel?.(fn);
      if (fn && entry.cancelled) {
        void fn();
      }
    },
    registerPause: (fn) => {
      entry.pauseFn = fn;
      options.registerPause?.(fn);
    },
    registerResume: (fn) => {
      entry.resumeFn = fn;
      options.registerResume?.(fn);
    },
  });
  entry.promise = entryPromise;
  if (docKey) {
    activeDownloads.set(docKey, entry);
    downloadProgressListeners.forEach((cb) => cb());
  }

  entryPromise.then(
    () => {},
    (err) => {
      downloadError = err;
    },
  ).finally(() => {
    if (docKey) {
      entry.cancelFn = null;
      entry.pauseFn = null;
      entry.resumeFn = null;
      entry.paused = false;
      activeDownloads.delete(docKey);
      downloadProgressListeners.forEach((cb) => cb());
      downloadFinishListeners.forEach((cb) =>
        cb({ docKey, ok: !downloadError, error: downloadError }),
      );
    }
  });

  return entryPromise;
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

  const noAssetRows = existing.filter((r) => !r.asset_id && r.local_uri);
  const noAssetFileUris = noAssetRows
    .map((r) => r.local_uri)
    .filter((u) => toFileUri(u).startsWith(FILE_SCHEME));
  if (noAssetFileUris.length) {
    await deleteLocalMediaFiles(noAssetFileUris);
  }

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
    // Без granularPermissions на Android 13+ проверка учитывала бы ещё и
    // READ_MEDIA_AUDIO, которое приложению не нужно.
    const perm = await MediaLibrary.getPermissionsAsync(false, MEDIA_GRANULAR);
    return !!perm.granted || perm.accessPrivileges === "limited";
  } catch {
    return false;
  }
}

/**
 * Ищет ассеты по точному URI внутри альбома с именем родительской папки.
 * Сопоставление по каноническому ключу (декодированный путь), без имён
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
      // MediaStore отдаёт некодированный путь, а Directory.list() — %-кодиро-
      // ванный. Сравниваем канонические ключи, иначе файлы с пробелами и
      // кириллицей не находятся и остаются битые миниатюры (B-16).
      const key = localUriKey(asset.uri);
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
 * Ждёт появления файла после операции MediaStore (Android 7–9 индексирует
 * новый файл с задержкой). Не бросает исключений и не блокирует JS-поток.
 */
async function waitForLocalFile(uri: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (localFileExists(uri)) return true;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  return localFileExists(uri);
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
  // Канонический ключ → исходный URI. Один файл может прийти в разных
  // кодировках (file:// с %20 и обычный путь), удалять его нужно один раз.
  const rawByKey = new Map<string, string>();
  for (const uri of uris ?? []) {
    if (typeof uri !== "string" || !uri.trim()) continue;
    const raw = toFileUri(uri.trim());
    const key = localUriKey(raw);
    if (key && !rawByKey.has(key)) rawByKey.set(key, raw);
  }
  const uniqueKeys = Array.from(rawByKey.keys());
  if (!uniqueKeys.length) return { deleted: 0, failed: 0 };

  // 1. Группируем URI по имени родительской папки = имени альбома.
  const byFolder = new Map<string, Set<string>>();
  for (const key of uniqueKeys) {
    const folder = parentFolderName(key);
    if (!folder) continue;
    const bucket = byFolder.get(folder) ?? new Set<string>();
    bucket.add(key);
    byFolder.set(folder, bucket);
  }

  // 2. Ищем ассеты в MediaLibrary (только при наличии прав).
  const assetIdByKey = new Map<string, string>();
  if (byFolder.size && (await canReadMediaLibrary())) {
    for (const [folder, wanted] of byFolder) {
      const found = await findAssetIdsInAlbum(folder, wanted);
      for (const [key, assetId] of found) assetIdByKey.set(key, assetId);
    }
  }

  // 3. Все найденные ассеты удаляем одним пакетным вызовом.
  const assetIds = Array.from(new Set(assetIdByKey.values()));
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
  const rest = uniqueKeys.filter((key) => !assetIdByKey.has(key));
  await runPool(rest, 8, async (key) => {
    const uri = rawByKey.get(key) ?? key;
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
  await runPool(uniqueKeys, 8, async (key) => {
    if (localFileExists(rawByKey.get(key) ?? key)) failed++;
    else deleted++;
  });

  return { deleted, failed };
}
