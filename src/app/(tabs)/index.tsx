import { Ionicons } from "@expo/vector-icons";
import { FlashList, FlashListRef } from "@shopify/flash-list";
import Constants from "expo-constants";
import { Directory, File } from "expo-file-system";
import * as LegacyFS from "expo-file-system/legacy";
import { Image } from "expo-image";
import * as IntentLauncher from "expo-intent-launcher";
import * as MediaLibrary from "expo-media-library/legacy";
import { useFocusEffect, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  BackHandler,
  Linking,
  NativeSyntheticEvent,
  NativeScrollEvent,
  PermissionsAndroid,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import ScrollToTopButton from "../../components/ScrollToTopButton";
import { createMutex, runPool } from "../../lib/concurrency";
import {
  getCloudDocNameIndex,
  getCloudDocSizeIndex,
  getDownloadedLocalMap,
  getPendingChat,
  getUploadedLocalMap,
  type DownloadedLocalRef,
  hasUploadPrivacyAck,
  isRandomIdPending,
  loadSettings,
  removeLocalCloudLink,
  removePendingChat,
  saveLocalCloudLink,
  savePendingChat,
  setUploadPrivacyAck,
  upsertCloudDoc,
} from "../../lib/db";
import { setViewerSession } from "../../lib/viewerStore";
import {
  buildDocMessage,
  docEternalUrl,
  docToAttachment,
  docToCloudDoc,
  fetchDocFromMessage,
  FloodControlError,
  formatBytes,
  generateRandomId,
  sendDocMessage,
  uploadFileToDocs,
} from "../../lib/vk";
import {
  canWriteToVkCloudDir,
  deleteDownloaded,
  deleteLocalMediaFiles,
  VK_CLOUD_DIR,
} from "../../lib/downloads";
import {
  localUriKey,
  normalizeLocalUri,
  toFileUri,
  toLocalPath,
} from "../../lib/localUri";

const ROOT_PATH = "/storage/emulated/0";
/** Идентификатор пакета для системного диалога «Все файлы» (B-21). */
const APP_PACKAGE =
  Constants.expoConfig?.android?.package ?? "com.anonymous.CloudGalleryApp";
const PHOTO_EXTS = new Set([
  "jpg",
  "jpeg",
  "png",
  "webp",
  "heic",
  "heif",
  "gif",
]);
const VIDEO_EXTS = new Set(["mp4", "mov", "mkv", "avi", "3gp", "webm"]);
const SUPPORTED_EXTS = new Set([...PHOTO_EXTS, ...VIDEO_EXTS]);

type SortMode = "size" | "newest" | "name";

interface DirEntry {
  name: string;
  path: string;
  uri: string;
}

interface MediaEntry {
  name: string;
  path: string;
  uri: string;
  ext: string;
  size: number;
  mtimeSec: number;
  isVideo: boolean;
}

const SHORTCUTS = [
  { label: "Корень", path: ROOT_PATH },
  { label: "Camera", path: `${ROOT_PATH}/DCIM/Camera` },
  { label: "Pictures", path: `${ROOT_PATH}/Pictures` },
  { label: "Download", path: `${ROOT_PATH}/Download` },
  { label: "vkUploaded", path: `${ROOT_PATH}/Pictures/vkUploaded` },
];

/** Отдаёт управление UI-потоку при переборе больших папок. */
function yieldToUi(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Реальная проверка доступа к общей памяти.
 *
 * На Android 11+ `Directory.list()` без MANAGE_EXTERNAL_STORAGE не бросает
 * ошибку, а молча возвращает пустой/обрезанный список. Поэтому проверяем
 * реальную запись в Pictures/vkCloud: без «Доступа ко всем файлам» она
 * падает с EACCES, и это нельзя спутать с пустой папкой.
 */
async function hasAndroidStorageAccess(): Promise<boolean> {
  if (Platform.OS !== "android") return true;
  const api = Number(Platform.Version) || 0;

  if (api < 30) {
    // Android 7–10: нужны оба разрешения, иначе запись/перенос файлов
    // упадёт уже после выбора файлов.
    const [read, write] = await Promise.all([
      PermissionsAndroid.check(
        PermissionsAndroid.PERMISSIONS.READ_EXTERNAL_STORAGE,
      ),
      PermissionsAndroid.check(
        PermissionsAndroid.PERMISSIONS.WRITE_EXTERNAL_STORAGE,
      ),
    ]);
    return read && write;
  }

  // На Android 11+ единственный надёжный признак — реальная запись в
  // Pictures/vkCloud: без MANAGE_EXTERNAL_STORAGE Directory.create() и
  // File.create() падают с EACCES, а list() может молча вернуть пустой список.
  // force: разрешение могли отозвать, пока приложение было свёрнуто.
  return canWriteToVkCloudDir(true);
}

// Сериализует fallback-создание/дополнение альбомов через MediaLibrary,
// чтобы параллельные перемещения файлов не создавали дубликаты альбомов.
const albumMutex = createMutex();

// Сериализует отправку документов в чат ВК: без гонок и с паузой между сообщениями.
const chatMutex = createMutex();

/**
 * Флаг на время сессии: после первой ошибки MediaLibrary с альбомом
 * (например, «Media library is corrupted» на MIUI) не пытаемся снова создать
 * ассет с альбомом — переходим на рабочий путь без альбома.
 */
let preferCreateAssetWithoutAlbum = false;

function isCorruptedMediaLibraryError(error: unknown): boolean {
  const message = String((error as any)?.message ?? error ?? "");
  return /corrupted/i.test(message);
}

function getExt(name: string): string {
  const idx = name.lastIndexOf(".");
  return idx >= 0 ? name.slice(idx + 1).toLowerCase() : "";
}

type UploadedLocalMap = Map<
  string,
  { size: number; mtime: number; docKey: string; msgId: number }
>;

interface LocalFileInfo {
  uri: string;
  size: number;
  mtimeSec: number;
}

function buildUniqueName(name: string): string {
  const idx = name.lastIndexOf(".");
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(
    d.getDate(),
  ).padStart(2, "0")}_${String(d.getHours()).padStart(2, "0")}${String(
    d.getMinutes(),
  ).padStart(2, "0")}${String(d.getSeconds()).padStart(2, "0")}`;
  if (idx < 0) return `${name}_${stamp}`;
  return `${name.slice(0, idx)}_${stamp}${name.slice(idx)}`;
}

/**
 * Размер/дата файла; exists = false и mtime = 0, если определить не удалось.
 */
async function statFileInfo(
  uri: string,
  fallbackSize: number,
  fallbackMtime: number,
): Promise<{ exists: boolean; size: number; mtimeSec: number }> {
  try {
    const info = await LegacyFS.getInfoAsync(uri);
    if (info.exists) {
      const raw = Number(info.modificationTime ?? 0);
      const mtimeSec = raw > 1e12 ? Math.floor(raw / 1000) : Math.floor(raw);
      return {
        exists: true,
        size: Number(info.size ?? fallbackSize),
        mtimeSec: mtimeSec || fallbackMtime,
      };
    }
  } catch {}
  return { exists: false, size: fallbackSize, mtimeSec: fallbackMtime };
}

/**
 * Размер и mtime из синхронных свойств File (P-06): мост вызывается один раз
 * на файл вместо полноценного async getInfoAsync на каждый файл.
 * null — если установленная версия expo-file-system таких свойств не даёт.
 */
function readFileStatSync(
  file: File,
): { size: number; mtimeSec: number } | null {
  const size = (file as unknown as { size?: unknown }).size;
  const rawMtime =
    (file as unknown as { modificationTime?: unknown }).modificationTime ??
    (file as unknown as { lastModified?: unknown }).lastModified;
  if (typeof size !== "number" || typeof rawMtime !== "number") return null;
  if (!Number.isFinite(rawMtime) || rawMtime <= 0) return null;
  const mtimeSec =
    rawMtime > 1e12 ? Math.floor(rawMtime / 1000) : Math.floor(rawMtime);
  return { size: Math.max(0, size), mtimeSec };
}

/** Максимум папок в LRU-кэше сканирования (P-07). */
const MAX_FOLDER_CACHE = 8;

function folderCacheGet<K, V>(cache: Map<K, V>, key: K): V | undefined {
  const value = cache.get(key);
  if (value === undefined) return undefined;
  // Касание ключа делает его самым свежим.
  cache.delete(key);
  cache.set(key, value);
  return value;
}

function folderCacheSet<K, V>(cache: Map<K, V>, key: K, value: V): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > MAX_FOLDER_CACHE) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
}

/**
 * Подтверждённая выгрузка: запись local_cloud именно для ЭТОГО файла
 * (uri + размер + mtime). Для произвольных папок этого достаточно, а
 * совпадение имени/размера там ничего не доказывает (B-01).
 */
function uploadedLinkFor(uploaded: UploadedLocalMap, item: MediaEntry) {
  // Directory.list() отдаёт %-кодированный URI, а в local_cloud путь мог быть
  // сохранён как в кодированном, так и в обычном виде — сравниваем канонически.
  return (
    uploaded.get(localUriKey(item.uri)) ??
    uploaded.get(normalizeLocalUri(item.uri)) ??
    uploaded.get(item.uri)
  );
}

function isUploadedLocally(
  uploaded: UploadedLocalMap,
  item: MediaEntry,
): boolean {
  const link = uploadedLinkFor(uploaded, item);
  if (!link) return false;
  if (link.size !== item.size) return false;
  if (!link.mtime) return true;
  return Math.abs(link.mtime - item.mtimeSec) <= 5;
}

type CloudCounterpart = { docKey: string; msgId: number };

/** Копии из облака: local_uri → документ (таблица cloud_downloads). */
type DownloadedLocalMap = Map<string, DownloadedLocalRef>;
/** Те же копии по фактическому имени файла (URI медиа может не совпадать). */
type DownloadedNameMap = Map<string, DownloadedLocalRef>;

/** Индекс облака по «имя|размер». */
type CloudNameIndex = Map<string, CloudCounterpart>;
/** Индекс облака по размеру; null — размер подходит нескольким документам. */
type CloudSizeIndex = Map<number, CloudCounterpart | null>;

/**
 * Всё, что нужно для сопоставления локального файла с облаком. Объект вместо
 * длинного списка аргументов: перепутать порядок индексов здесь слишком легко.
 */
interface CloudMatchIndex {
  /** Подтверждённые выгрузки: local_uri → документ (local_cloud). */
  uploaded: UploadedLocalMap;
  /** Скачанные копии: local_uri → документ (cloud_downloads). */
  downloaded: DownloadedLocalMap;
  /** Те же копии по фактическому имени файла. */
  downloadedByName: DownloadedNameMap;
  cloudNames: CloudNameIndex;
  cloudSizes: CloudSizeIndex;
  uploadedDir: string;
}

/**
 * Служебные папки приложения: Pictures/vkCloud (скачанное из облака) и папка
 * выгрузки (по умолчанию Pictures/vkUploaded). Файлы здесь уже были в облаке.
 */
function isServiceFolderFile(uri: string, uploadedDir: string): boolean {
  const path = toLocalPath(uri).replace(/\/+$/, "");
  const dirs = [VK_CLOUD_DIR, uploadedDir]
    .map((dir) => toLocalPath(dir).replace(/\/+$/, ""))
    .filter(Boolean);
  return dirs.some((dir) => path === dir || path.startsWith(`${dir}/`));
}

/** Суффикс, который buildUniqueName добавляет при переносе в vkUploaded. */
const UPLOADED_NAME_STAMP_RE = /_\d{8}_\d{6}(?=\.[^.]+$|$)/;
/** Суффикс, который withDocSuffix добавляет при коллизии имён в vkCloud. */
const DOC_SUFFIX_RE = /_doc_?-?\d+_\d+(?=\.[^.]+$|$)/i;

/**
 * Варианты исходного имени файла: перемещение в vkUploaded и скачивание с
 * коллизией добавляют суффиксы, которых нет в названии облачного документа.
 */
function cloudNameCandidates(name: string): string[] {
  const out: string[] = [];
  let current = String(name ?? "").toLowerCase();
  for (let i = 0; i < 4; i++) {
    if (!out.includes(current)) out.push(current);
    const next = current
      .replace(UPLOADED_NAME_STAMP_RE, "")
      .replace(DOC_SUFFIX_RE, "");
    if (next === current) break;
    current = next;
  }
  return out;
}

/**
 * Копия из облака по записи cloud_downloads: сначала по точному URI, затем по
 * фактическому имени файла. Для медиа MediaLibrary может отдать content:// или
 * другой путь, поэтому URI из учёта не всегда совпадает с путём в папке.
 */
function findDownloadedCounterpart(
  index: CloudMatchIndex,
  item: MediaEntry,
): CloudCounterpart | null {
  const byName = isServiceFolderFile(item.uri, index.uploadedDir)
    ? index.downloadedByName.get(item.name.toLowerCase())
    : undefined;
  const copy =
    index.downloaded.get(localUriKey(item.uri)) ??
    index.downloaded.get(normalizeLocalUri(item.uri)) ??
    index.downloaded.get(item.uri) ??
    byName;
  if (!copy) return null;
  // Размер — единственная проверка целостности: файл могли заменить на другой.
  if (copy.size > 0 && item.size > 0 && copy.size !== item.size) return null;
  return { docKey: copy.docKey, msgId: copy.msgId };
}

/**
 * Файл из служебной папки, для которого есть однозначное совпадение с облаком.
 * Сначала «имя + размер» по индексу облака, затем — уникальный размер: фото,
 * скачанное браузером, называется иначе, но байты те же. Заменяет потерянные
 * записи local_cloud и cloud_downloads.
 */
function findServiceFolderCounterpart(
  index: CloudMatchIndex,
  item: MediaEntry,
): CloudCounterpart | null {
  if (!index.cloudNames.size && !index.cloudSizes.size) return null;
  if (!isServiceFolderFile(item.uri, index.uploadedDir)) return null;
  for (const name of cloudNameCandidates(item.name)) {
    const match = index.cloudNames.get(`${name}|${item.size}`);
    if (match) return match;
  }
  // null в индексе означает «размер неоднозначен» — такую метку не ставим.
  if (item.size <= 0) return null;
  return index.cloudSizes.get(item.size) ?? null;
}

/**
 * Файл уже есть в облаке: подтверждённая выгрузка (local_cloud), точная
 * скачанная копия или файл в служебной папке, однозначно найденный в облаке.
 */
function isInCloud(index: CloudMatchIndex, item: MediaEntry): boolean {
  if (isUploadedLocally(index.uploaded, item)) return true;
  return (
    findDownloadedCounterpart(index, item) !== null ||
    findServiceFolderCounterpart(index, item) !== null
  );
}

/** random_id, не занятый другой записью очереди отправки (B-04). */
async function generateUniqueRandomId(): Promise<number> {
  for (let i = 0; i < 10; i++) {
    const id = generateRandomId();
    if (!(await isRandomIdPending(id))) return id;
  }
  return generateRandomId();
}

/**
 * Переносит файл в папку «уже загруженных» и возвращает его точное новое
 * расположение (B-03: без перемещения между альбомами MediaStore).
 */
async function moveFileToDir(
  fileUri: string,
  targetDirPath: string,
  fallbackSize: number,
  fallbackMtime: number,
): Promise<LocalFileInfo | null> {
  const srcFile = new File(fileUri);
  if (!srcFile.exists) return null;

  const cleanDir = targetDirPath.replace(/\/+$/, "");
  const destDir = new Directory(toFileUri(cleanDir));

  try {
    if (!destDir.exists) {
      destDir.create({ intermediates: true, idempotent: true });
    }
    const existing = new File(destDir, srcFile.name);
    if (existing.exists) {
      srcFile.rename(buildUniqueName(srcFile.name));
      // rename мог тихо не сработать — тогда двигать нечего.
      if (!srcFile.exists) return null;
    }
    srcFile.move(destDir);
    // После rename/move объект File указывает на новое расположение —
    // берём фактический URI, а не склейку пути вручную.
    if (!srcFile.exists) return null;
    const finalUri = normalizeLocalUri(srcFile.uri);
    const info = await statFileInfo(finalUri, fallbackSize, fallbackMtime);
    if (!info.exists) return null;
    // Размер — единственная проверка целостности после переноса (B-17).
    if (fallbackSize > 0 && info.size !== fallbackSize) return null;
    return { uri: finalUri, size: info.size, mtimeSec: info.mtimeSec };
  } catch (error) {
    if (__DEV__) {
      console.warn(
        "moveFileToDir: перенос через ФС не удался, пробуем MediaLibrary:",
        error,
      );
    }
    // Fallback через MediaLibrary — тоже без addAssetsToAlbum (B-03).
    const albumName = cleanDir.split("/").pop() || "vkUploaded";
    const holder: { asset: MediaLibrary.Asset | null } = { asset: null };
    await albumMutex.runExclusive(async () => {
      // Ошибки чтения альбома (Android 13–15 с ограниченным доступом) не
      // должны прерывать перенос: пробуем создать ассет без альбома.
      try {
        const album = await MediaLibrary.getAlbumAsync(albumName);
        if (album && !preferCreateAssetWithoutAlbum) {
          holder.asset = await MediaLibrary.createAssetAsync(
            srcFile.uri,
            album,
          );
          if (holder.asset) return;
        }
      } catch (error) {
        holder.asset = null;
        if (isCorruptedMediaLibraryError(error)) {
          preferCreateAssetWithoutAlbum = true;
        }
      }

      try {
        // Альбом создаётся сразу с файлом внутри — без диалога перемещения.
        const newAlbum = await MediaLibrary.createAlbumAsync(
          albumName,
          undefined,
          false,
          srcFile.uri,
        );
        const page = await MediaLibrary.getAssetsAsync({
          album: newAlbum,
          first: 100,
          mediaType: ["photo", "video"],
          sortBy: "creationTime",
        });
        const matches = page.assets
          .filter(
            (a) => a.filename.toLowerCase() === srcFile.name.toLowerCase(),
          )
          .sort((a, b) => b.creationTime - a.creationTime);
        holder.asset = matches[0] ?? null;
      } catch {
        holder.asset = null;
      }

      if (!holder.asset) {
        // Платформа без initialAssetLocalUri — создаём ассет и альбом.
        try {
          const asset = await MediaLibrary.createAssetAsync(srcFile.uri);
          await MediaLibrary.createAlbumAsync(albumName, asset, false);
          holder.asset = asset;
        } catch {
          holder.asset = null;
        }
      }
    });

    const asset = holder.asset;
    if (!asset) {
      // Где именно оказался файл — неизвестно, исходник оставляем на месте.
      return null;
    }
    // Удалять исходник можно только после подтверждения, что ассет реально
    // создан: иначе потеряется единственная копия файла.
    const assetUri = normalizeLocalUri(asset.uri);
    const assetInfo = await statFileInfo(assetUri, fallbackSize, fallbackMtime);
    if (!assetInfo.exists) return null;
    if (fallbackSize > 0 && assetInfo.size !== fallbackSize) return null;
    try {
      if (srcFile.exists) {
        // Удаляем через MediaStore: прямой File.delete() оставляет в галерее
        // битую запись на уже несуществующий файл. Если удалить не удалось,
        // исходник остаётся (дубликат безопаснее потери данных).
        await deleteLocalMediaFiles([srcFile.uri]);
      }
    } catch {}
    return {
      uri: assetUri,
      size: assetInfo.size,
      mtimeSec: assetInfo.mtimeSec,
    };
  }
}

export default function DeviceTabScreen() {
  const router = useRouter();
  const { width } = useWindowDimensions();
  const itemSize = Math.floor((width - 8) / 3);
  const scanIdRef = useRef(0);
  // Защита от обновлений состояния после размонтирования экрана (B-27).
  const mountedRef = useRef(true);
  // Реф FlashList для мгновенной прокрутки в начало по кнопке «Наверх».
  const listRef = useRef<FlashListRef<MediaEntry>>(null);
  const [showScrollTop, setShowScrollTop] = useState(false);

  const [currentPath, setCurrentPath] = useState(ROOT_PATH);
  const [dirs, setDirs] = useState<DirEntry[]>([]);
  const [media, setMedia] = useState<MediaEntry[]>([]);
  const [uploadedLocal, setUploadedLocal] = useState<UploadedLocalMap>(
    new Map(),
  );
  // Копии из облака и однозначный индекс облака: вместе с uploadedLocal они
  // позволяют отметить файлы, у которых запись local_cloud потерялась.
  const [downloadedLocal, setDownloadedLocal] = useState<DownloadedLocalMap>(
    new Map(),
  );
  const [cloudNameIndex, setCloudNameIndex] = useState<CloudNameIndex>(
    new Map(),
  );
  const [cloudSizeIndex, setCloudSizeIndex] = useState<CloudSizeIndex>(
    new Map(),
  );
  const [uploadedDir, setUploadedDir] = useState("");

  // Имя файла может отличаться от URI в учёте скачиваний — индексируем копии
  // по фактическому имени, чтобы метка «в облаке» не зависела от формата URI.
  const downloadedByName = useMemo(() => {
    const map: DownloadedNameMap = new Map();
    for (const ref of downloadedLocal.values()) {
      const name = String(ref.fileName ?? "").trim().toLowerCase();
      if (name && !map.has(name)) map.set(name, ref);
    }
    return map;
  }, [downloadedLocal]);

  // Единый набор индексов: все проверки «файл есть в облаке» идут через него.
  const cloudMatch = useMemo<CloudMatchIndex>(
    () => ({
      uploaded: uploadedLocal,
      downloaded: downloadedLocal,
      downloadedByName,
      cloudNames: cloudNameIndex,
      cloudSizes: cloudSizeIndex,
      uploadedDir,
    }),
    [
      uploadedLocal,
      downloadedLocal,
      downloadedByName,
      cloudNameIndex,
      cloudSizeIndex,
      uploadedDir,
    ],
  );
  const [sortMode, setSortMode] = useState<SortMode>("size");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [selectMode, setSelectMode] = useState(false);
  const [hasAccess, setHasAccess] = useState(true);
  const [loadingFolder, setLoadingFolder] = useState(false);
  const [error, setError] = useState("");

  const [uploading, setUploading] = useState(false);
  const [uploadStatus, setUploadStatus] = useState("");
  const [uploadPct, setUploadPct] = useState(0);

  const scanCacheRef = useRef<
    Map<string, { dirs: DirEntry[]; media: MediaEntry[] }>
  >(new Map());
  const stopUploadRef = useRef(false);
  const uploadDoneRef = useRef(0);
  // Текущая открытая папка и признак выгрузки — чтобы поздние ответы
  // сканирования/выгрузки не подменяли список чужой папки (B-07).
  const currentPathRef = useRef(currentPath);
  const uploadingRef = useRef(false);

  useEffect(() => {
    currentPathRef.current = currentPath;
  }, [currentPath]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadUploadedLocal = useCallback(async () => {
    const [map, downloaded, cloudNames, cloudSizes, s] = await Promise.all([
      getUploadedLocalMap(),
      getDownloadedLocalMap(),
      getCloudDocNameIndex(),
      getCloudDocSizeIndex(),
      loadSettings(),
    ]);
    if (!mountedRef.current) return;
    setUploadedLocal(map);
    setDownloadedLocal(downloaded);
    setCloudNameIndex(cloudNames);
    setCloudSizeIndex(cloudSizes);
    setUploadedDir(s.uploadedDir);
  }, []);

  const scanFolder = useCallback(
    async (targetPath: string, myScanId: number, background = false) => {
      // Устаревшим считается и «старый» скан, и скан другой папки:
      // последний вызов должен соответствовать текущему пути (B-07).
      const isStale = () =>
        !mountedRef.current ||
        scanIdRef.current !== myScanId ||
        currentPathRef.current !== targetPath;

      const dir = new Directory(toFileUri(targetPath));
      if (!dir.exists) {
        if (isStale()) return;
        setDirs([]);
        setMedia([]);
        if (!background) setError(`Папка не найдена: ${targetPath}`);
        if (!background) setLoadingFolder(false);
        return;
      }

      const items = dir.list();
      const basePath = targetPath.replace(/\/+$/, "");
      const nextDirs: DirEntry[] = [];
      const candidates: {
        name: string;
        path: string;
        uri: string;
        ext: string;
      }[] = [];

      let iterated = 0;
      for (const item of items) {
        if (isStale()) return;
        // На папках с тысячами файлов даём UI-потоку отрисовать кадр.
        if (++iterated % 100 === 0) await yieldToUi();
        if (item instanceof Directory) {
          nextDirs.push({
            name: item.name,
            path: `${basePath}/${item.name}`,
            uri: item.uri,
          });
        } else if (item instanceof File) {
          const ext = getExt(item.name);
          if (!SUPPORTED_EXTS.has(ext)) continue;
          candidates.push({
            name: item.name,
            path: `${basePath}/${item.name}`,
            uri: item.uri,
            ext,
          });
        }
      }

      if (isStale()) return;
      nextDirs.sort((a, b) => a.name.localeCompare(b.name));
      setDirs(nextDirs);
      setHasAccess(true);

      // Размер и дату изменения берём синхронно из File (P-06): это один
      // вызов моста на файл вместо async getInfoAsync. getInfoAsync остаётся
      // только как fallback, если нужных свойств в сборке нет.
      const nextMedia: MediaEntry[] = [];
      let statted = 0;
      await runPool(
        candidates,
        16,
        async (c) => {
          if (isStale()) return;
          // readFileStatSync — синхронный вызов моста; на слабых Android 7–9
          // тысячи таких вызовов подряд подвешивают UI.
          if (++statted % 40 === 0) await yieldToUi();
          try {
            const file = new File(c.uri);
            if (!file.exists) return;

            const syncStat = readFileStatSync(file);
            if (syncStat) {
              nextMedia.push({
                name: c.name,
                path: c.path,
                uri: c.uri,
                ext: c.ext,
                size: syncStat.size,
                mtimeSec: syncStat.mtimeSec,
                isVideo: VIDEO_EXTS.has(c.ext),
              });
              return;
            }

            const info = await LegacyFS.getInfoAsync(c.uri);
            if (isStale()) return;
            if (!info.exists) return;
            const raw = Number(info.modificationTime ?? 0);
            const mtimeSec =
              raw > 1e12 ? Math.floor(raw / 1000) : Math.floor(raw);
            nextMedia.push({
              name: c.name,
              path: c.path,
              uri: c.uri,
              ext: c.ext,
              size: Number(info.size ?? 0),
              mtimeSec,
              isVideo: VIDEO_EXTS.has(c.ext),
            });
          } catch {}
        },
        // Остановка пула — по тому же признаку устаревания скана (P-16).
        () => isStale(),
      );

      if (isStale()) return;
      setMedia(nextMedia);
      folderCacheSet(scanCacheRef.current, targetPath, {
        dirs: nextDirs,
        media: nextMedia,
      });
      if (!background) setLoadingFolder(false);
    },
    [],
  );

  const readFolder = useCallback(
    async (targetPath: string, forceRescan = false) => {
      const myScanId = ++scanIdRef.current;
      setLoadingFolder(true);
      setError("");

      await new Promise((r) => setTimeout(r, 0));
      if (
        !mountedRef.current ||
        scanIdRef.current !== myScanId ||
        currentPathRef.current !== targetPath
      ) {
        return;
      }

      try {
        if (Platform.OS === "android") {
          // Android 7–10: READ+WRITE, Android 11+: фактический доступ к
          // общей памяти (list() без MANAGE молча возвращает пустоту).
          const ok = await hasAndroidStorageAccess();
          if (
            !mountedRef.current ||
            scanIdRef.current !== myScanId ||
            currentPathRef.current !== targetPath
          ) {
            return;
          }
          setHasAccess(ok);
          if (!ok) {
            setDirs([]);
            setMedia([]);
            setLoadingFolder(false);
            return;
          }
        }

        const cached = !forceRescan
          ? folderCacheGet(scanCacheRef.current, targetPath)
          : undefined;
        if (cached) {
          // Stale-while-revalidate: мгновенно показываем кэш,
          // пересканирование тихо идёт в фоне.
          if (!mountedRef.current || currentPathRef.current !== targetPath) {
            return;
          }
          setDirs(cached.dirs);
          setMedia(cached.media);
          setHasAccess(true);
          setTimeout(() => {
            scanFolder(targetPath, myScanId, true);
          }, 0);
          setLoadingFolder(false);
          return;
        }

        await scanFolder(targetPath, myScanId, false);
      } catch (e: any) {
        if (
          !mountedRef.current ||
          scanIdRef.current !== myScanId ||
          currentPathRef.current !== targetPath
        ) {
          return;
        }
        setHasAccess(false);
        setError(e?.message ?? String(e));
        setLoadingFolder(false);
      }
    },
    [scanFolder],
  );

  useFocusEffect(
    useCallback(() => {
      loadUploadedLocal();
      readFolder(currentPath, false);
    }, [currentPath, loadUploadedLocal, readFolder]),
  );

  const navigateTo = useCallback((path: string) => {
    // Во время выгрузки навигация запрещена: иначе завершающий rescan
    // подменит список файлов другой папки (B-07).
    if (uploadingRef.current) {
      Alert.alert(
        "Идёт выгрузка",
        "Дождись окончания или нажми «Стоп», чтобы сменить папку.",
      );
      return;
    }
    currentPathRef.current = path;
    setSelectMode(false);
    setSelected(new Set());
    setShowScrollTop(false);
    setDirs([]);
    setMedia([]);
    setCurrentPath(path);
  }, []);

  const goUp = useCallback(() => {
    if (selectMode) {
      setSelectMode(false);
      setSelected(new Set());
      return true;
    }
    if (currentPath === ROOT_PATH) return false;
    const parent =
      currentPath.slice(0, currentPath.lastIndexOf("/")) || ROOT_PATH;
    navigateTo(parent.length < ROOT_PATH.length ? ROOT_PATH : parent);
    return true;
  }, [currentPath, navigateTo, selectMode]);

  useFocusEffect(
    useCallback(() => {
      const sub = BackHandler.addEventListener("hardwareBackPress", goUp);
      return () => sub.remove();
    }, [goUp]),
  );

  const requestAccess = async () => {
    try {
      const apiLevel = Number(Platform.Version) || 0;
      if (apiLevel < 30) {
        // Android 7–10: нужны и чтение, и запись — иначе перенос/удаление
        // файлов упадёт уже после выбора.
        const res = await PermissionsAndroid.requestMultiple([
          PermissionsAndroid.PERMISSIONS.READ_EXTERNAL_STORAGE,
          PermissionsAndroid.PERMISSIONS.WRITE_EXTERNAL_STORAGE,
        ]);
        const readRes =
          res[PermissionsAndroid.PERMISSIONS.READ_EXTERNAL_STORAGE];
        const writeRes =
          res[PermissionsAndroid.PERMISSIONS.WRITE_EXTERNAL_STORAGE];
        const granted =
          readRes === PermissionsAndroid.RESULTS.GRANTED &&
          writeRes === PermissionsAndroid.RESULTS.GRANTED;

        if (granted) {
          await readFolder(currentPath, true);
          return;
        }

        const blocked =
          readRes === PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN ||
          writeRes === PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN;
        if (blocked) {
          // Повторный системный диалог не появится — только настройки.
          await Linking.openSettings();
          return;
        }

        Alert.alert(
          "Нет доступа к памяти",
          "Разрешите доступ к файлам и медиа в настройках приложения, иначе папки будут пустыми.",
          [
            { text: "Отмена", style: "cancel" },
            {
              text: "Настройки",
              onPress: () => {
                void Linking.openSettings();
              },
            },
          ],
        );
        return;
      }

      // Android 11+: цепочка интентов, как в настройках. Первый открывает
      // страницу «Все файлы» конкретно для приложения, второй — общий список.
      let opened = false;
      try {
        await IntentLauncher.startActivityAsync(
          IntentLauncher.ActivityAction.MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
          { data: `package:${APP_PACKAGE}` },
        );
        opened = true;
      } catch {
        try {
          await IntentLauncher.startActivityAsync(
            IntentLauncher.ActivityAction.MANAGE_ALL_FILES_ACCESS_PERMISSION,
          );
          opened = true;
        } catch {
          opened = false;
        }
      }
      if (!opened) {
        await Linking.openSettings();
      }

      // Пользователь мог выдать доступ, пока activity была открыта.
      await readFolder(currentPath, true);
    } catch (e: any) {
      setError(e?.message ?? String(e));
    }
  };

  const sortedMedia = useMemo(() => {
    const list = [...media];
    if (sortMode === "size") {
      return list.sort((a, b) => b.size - a.size);
    }
    if (sortMode === "newest") {
      return list.sort((a, b) => b.mtimeSec - a.mtimeSec);
    }
    return list.sort((a, b) => a.name.localeCompare(b.name));
  }, [media, sortMode]);

  // Производные списки считаются один раз на изменение выделения (P-14).
  const selectedBytes = useMemo(
    () =>
      sortedMedia
        .filter((m) => selected.has(m.uri))
        .reduce((acc, m) => acc + m.size, 0),
    [sortedMedia, selected],
  );

  const selectedMedia = useMemo(
    () => sortedMedia.filter((m) => selected.has(m.uri)),
    [sortedMedia, selected],
  );
  const toUpload = useMemo(
    () => selectedMedia.filter((m) => !isInCloud(cloudMatch, m)),
    [selectedMedia, cloudMatch],
  );
  const toDeleteLocal = useMemo(
    () => selectedMedia.filter((m) => isInCloud(cloudMatch, m)),
    [selectedMedia, cloudMatch],
  );

  const cycleSort = () => {
    setSortMode((p) =>
      p === "size" ? "newest" : p === "newest" ? "name" : "size",
    );
  };

  // Показываем кнопку «Наверх» только после скролла ниже 300 пкс, и только
  // при смене флага — иначе на каждый тик onScroll будет ререндер списка.
  const handleListScroll = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      const next = e.nativeEvent.contentOffset.y > 300;
      if (showScrollTop !== next) setShowScrollTop(next);
    },
    [showScrollTop],
  );

  const scrollToTop = useCallback(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
    setShowScrollTop(false);
  }, []);

  const toggleItem = useCallback((uri: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(uri)) next.delete(uri);
      else next.add(uri);
      if (next.size === 0) setSelectMode(false);
      return next;
    });
  }, []);

  const selectTop10NotInCloud = () => {
    const bySize = [...media]
      .filter((m) => !isInCloud(cloudMatch, m))
      .sort((a, b) => b.size - a.size)
      .slice(0, 10);
    if (!bySize.length) {
      Alert.alert("Готово", "Все медиа в этой папке уже есть в облаке.");
      return;
    }
    setSelectMode(true);
    setSelected(new Set(bySize.map((x) => x.uri)));
  };

  const openMediaViewer = useCallback(
    (index: number) => {
      setViewerSession(
        sortedMedia.map((m) => ({
          url: m.uri,
          title: m.name,
          ext: m.ext,
          size: m.size,
          isLocal: true,
          filePath: m.path,
        })),
        index,
      );
      router.push("/viewer");
    },
    [router, sortedMedia],
  );

  const handleStopUpload = () => {
    stopUploadRef.current = true;
  };

  const handleUploadSelected = async () => {
    const chosen = sortedMedia.filter((m) => selected.has(m.uri));
    if (!chosen.length) return;

    const s = await loadSettings();
    if (!mountedRef.current) return;
    if (!s.vkToken || !s.groupId || !s.peerId) {
      Alert.alert(
        "Нет настроек VK",
        "Сначала заполни токен, ID группы и проверь VK на вкладке Настройки.",
      );
      return;
    }

    const peerId = Number(s.peerId);
    // Ключ очереди привязан к диалогу: pending_chat очищается при смене чата,
    // поэтому вложения старого диалога не уйдут в новый (B-08).
    const chatKey = `${s.groupId.replace(/\D/g, "")}:${peerId}`;
    const alreadyInUploadedDir =
      currentPath.replace(/\/+$/, "") === s.uploadedDir.replace(/\/+$/, "");

    // Одноразовое предупреждение: файлы становятся документами сообщества,
    // а в открытой группе любой может получить их по ссылке (S-06).
    if (!(await hasUploadPrivacyAck())) {
      const accepted = await new Promise<boolean>((resolve) => {
        Alert.alert(
          "Файлы станут документами сообщества",
          "Файлы загружаются в раздел «Документы» сообщества ВК. В открытой группе они доступны по ссылке любому участнику, поэтому рекомендуется закрытая группа.",
          [
            { text: "Отмена", style: "cancel", onPress: () => resolve(false) },
            { text: "Понятно", onPress: () => resolve(true) },
          ],
          // Закрытие диалога «Назад»/тапом мимо не запускает выгрузку.
          { cancelable: true, onDismiss: () => resolve(false) },
        );
      });
      if (!accepted) return;
      await setUploadPrivacyAck();
    }

    stopUploadRef.current = false;
    uploadingRef.current = true;
    uploadDoneRef.current = 0;
    let ok = 0;
    let skipped = 0;
    let failed = 0;
    let firstErrorMessage = "";
    let lastUploadProgressUpdate = 0;
    let flood = false;

    // Учёт обработанных файлов: успех, пропуск и ошибка (B-24).
    // Отмена по «Стоп» обработанным файлом не считается.
    const bumpProgress = (name: string, suffix = "") => {
      uploadDoneRef.current++;
      if (!mountedRef.current) return;
      setUploadStatus(
        `Выгрузка: ${uploadDoneRef.current} / ${chosen.length} · ${name}${suffix}`,
      );
    };

    try {
      setUploading(true);

      // Единый конвейер: загрузка в Docs (2 потока) → отправка в чат (сериально через chatMutex).
      await runPool(
        chosen,
        2,
        async (item) => {
          try {
            if (stopUploadRef.current) return;

            const pkey = `${chatKey}|${item.uri}|${item.size}|${item.mtimeSec}`;

            // «Уже в облаке»: подтверждённая выгрузка (local_cloud), точная
            // скачанная копия или файл из служебной папки, однозначно
            // найденный в индексе облака. Переносим только файлы с реальной
            // записью local_cloud — у остальных новый путь привязывать не к чему.
            const ownLink = isUploadedLocally(uploadedLocal, item)
              ? (uploadedLinkFor(uploadedLocal, item) ?? null)
              : null;
            const inCloud = isInCloud(cloudMatch, item);
            if (inCloud) {
              skipped++;
              bumpProgress(item.name, " (уже в облаке)");
              const link = ownLink;
              if (s.moveAfterUpload && !alreadyInUploadedDir && link?.docKey) {
                try {
                  const moved = await moveFileToDir(
                    item.uri,
                    s.uploadedDir,
                    item.size,
                    item.mtimeSec,
                  );
                  if (moved) {
                    // Перенос состоялся — связь теперь указывает на новый путь.
                    await removeLocalCloudLink(item.uri);
                    await saveLocalCloudLink({
                      local_path: moved.uri,
                      size: moved.size,
                      mtime: moved.mtimeSec,
                      doc_key: link.docKey,
                      msg_id: link.msgId,
                      verified_at: Math.floor(Date.now() / 1000),
                    });
                  }
                } catch {}
              }
              return;
            }

            if (mountedRef.current) {
              setUploadStatus(
                `Выгрузка: ${uploadDoneRef.current} / ${chosen.length} · ${item.name}`,
              );
            }

            const pending = await getPendingChat(pkey);
            let attach = pending?.attach ?? "";
            let savedDoc: any = null;
            if (pending?.doc_json) {
              try {
                savedDoc = JSON.parse(pending.doc_json);
              } catch {
                savedDoc = null;
              }
            }

            // Один random_id на файл: ретраи и возобновление после flood
            // не должны создавать дубль сообщения в чате (B-04).
            let randomId = Number(pending?.random_id ?? 0);
            if (!randomId) randomId = await generateUniqueRandomId();

            if (!attach) {
              try {
                savedDoc = await uploadFileToDocs(
                  s.vkToken,
                  s.groupId,
                  item.uri,
                  item.name,
                  (frac) => {
                    if (!mountedRef.current) return;
                    const now = Date.now();
                    if (frac === 1 || now - lastUploadProgressUpdate >= 200) {
                      lastUploadProgressUpdate = now;
                      setUploadPct(Math.round(frac * 100));
                    }
                  },
                );
                attach = docToAttachment(savedDoc);
                // Полный JSON документа сохраняем, чтобы возобновлённая
                // отправка тоже попала в индекс облака (B-09).
                await savePendingChat({
                  pkey,
                  chat_key: chatKey,
                  attach,
                  title: item.name,
                  size: item.size,
                  folder: currentPath,
                  random_id: randomId,
                  doc_json: JSON.stringify(savedDoc),
                });
              } catch (err: any) {
                if (err instanceof FloodControlError) {
                  stopUploadRef.current = true;
                  flood = true;
                  failed++;
                  bumpProgress(item.name);
                  return;
                }
                failed++;
                bumpProgress(item.name);
                if (!firstErrorMessage) {
                  firstErrorMessage = err?.message ?? String(err);
                }
                return;
              }
            } else if (!pending?.random_id) {
              // Возобновление старой очереди: фиксируем random_id ДО отправки.
              await savePendingChat({
                pkey,
                chat_key: chatKey,
                attach,
                title: pending?.title ?? item.name,
                size: pending?.size ?? item.size,
                folder: pending?.folder ?? currentPath,
                random_id: randomId,
                doc_json: pending?.doc_json ?? "",
              });
            }

            await chatMutex.runExclusive(async () => {
              if (stopUploadRef.current) return;

              const text = buildDocMessage(
                item.name,
                item.size,
                item.ext,
                item.mtimeSec,
                currentPath,
                docEternalUrl(savedDoc ?? attach),
              );

              const msgId = await sendDocMessage(
                s.vkToken,
                peerId,
                attach,
                text,
                randomId,
              );
              await removePendingChat(pkey);

              // Пауза между отправками, чтобы не ловить VK flood (6 Too many requests).
              await new Promise((res) => setTimeout(res, 350));

              // Документ обязан попасть в индекс: берём сохранённый JSON
              // из очереди (B-09), иначе дозапрашиваем документ из чата.
              if (!savedDoc) {
                savedDoc = await fetchDocFromMessage(
                  s.vkToken,
                  peerId,
                  msgId,
                  attach,
                );
              }
              if (savedDoc) {
                // При первичной выгрузке фото VK может ещё не generarть
                // preview (превью могло не быть готово на момент docs.save).
                // Дозапрашиваем документ из чата, чтобы превью сохранилось
                // в индекс облака сразу.
                if (
                  PHOTO_EXTS.has(item.ext) &&
                  !savedDoc?.preview?.photo?.sizes
                ) {
                  const refetched = await fetchDocFromMessage(
                    s.vkToken,
                    peerId,
                    msgId,
                    attach,
                  );
                  if (refetched?.preview?.photo?.sizes) {
                    savedDoc = refetched;
                  }
                }
                await upsertCloudDoc(docToCloudDoc(savedDoc, msgId, text));
              }

              // Запоминаем ТОЧНОЕ расположение локальной копии — только по
              // этой записи потом можно безопасно удалять файл (B-01/B-02).
              let localInfo: LocalFileInfo = {
                uri: item.uri,
                size: item.size,
                mtimeSec: item.mtimeSec,
              };
              if (s.moveAfterUpload && !alreadyInUploadedDir) {
                try {
                  const moved = await moveFileToDir(
                    item.uri,
                    s.uploadedDir,
                    item.size,
                    item.mtimeSec,
                  );
                  if (moved) localInfo = moved;
                } catch {}
              }

              if (savedDoc) {
                try {
                  await saveLocalCloudLink({
                    local_path: localInfo.uri,
                    size: localInfo.size,
                    mtime: localInfo.mtimeSec,
                    doc_key: `doc${savedDoc.owner_id}_${savedDoc.id}`,
                    msg_id: msgId,
                    verified_at: Math.floor(Date.now() / 1000),
                  });
                } catch (e) {
                  if (__DEV__) {
                    console.warn("saveLocalCloudLink failed:", e);
                  }
                }
              }

              ok++;
              bumpProgress(item.name);
            });
          } catch (err: any) {
            const isFlood = err instanceof FloodControlError;
            if (isFlood) {
              flood = true;
              stopUploadRef.current = true;
            }
            failed++;
            // Первая причина важнее счётчика: покажем её в итоговом алерте (S-08).
            if (!firstErrorMessage) {
              firstErrorMessage = err?.message ?? String(err);
            }
            // Отмена по «Стоп» не считается обработанным файлом (B-24).
            if (isFlood || !stopUploadRef.current) {
              bumpProgress(item.name);
            }
          }
        },
        () => stopUploadRef.current,
      );
    } catch (error: any) {
      // Непредвиденная ошибка конвейера — поштучные ошибки уже учтены.
      if (__DEV__) {
        console.warn("handleUploadSelected pool failed:", error);
      }
      if (!failed) {
        failed++;
        firstErrorMessage = error?.message ?? String(error);
      }
    } finally {
      uploadingRef.current = false;
      if (mountedRef.current) {
        setUploading(false);
        setUploadStatus("");
        setUploadPct(0);
        setSelectMode(false);
        setSelected(new Set());
      }
      await loadUploadedLocal();

      // Обновляем ту папку, которая открыта сейчас, а не захваченную
      // замыканием на момент нажатия «В облако» (B-07).
      const shownPath = currentPathRef.current;
      scanCacheRef.current.delete(currentPath);
      scanCacheRef.current.delete(s.uploadedDir);
      scanCacheRef.current.delete(shownPath);
      await readFolder(shownPath, true);

      if (mountedRef.current) {
        if (flood) {
          Alert.alert(
            "Лимит ВК (100 сообщений за раз)",
            "Отправь любое сообщение (хоть '.') в чат группы ВК и повтори загрузку. Уже загруженные файлы остаются в очереди и отправятся при следующем запуске.",
          );
        } else {
          Alert.alert(
            "Загрузка завершена",
            `Загружено: ${ok}\nУже было в облаке: ${skipped}\nОшибок: ${failed}${
              failed > 0 && firstErrorMessage
                ? `\nПричина: ${firstErrorMessage}`
                : ""
            }`,
          );
        }
      }
    }
  };

  const handleBatchDeleteLocal = async () => {
    if (toDeleteLocal.length === 0) return;
    const confirmed = await new Promise<boolean>((resolve) => {
      Alert.alert(
        "Удалить с устройства?",
        "Выбранные файлы будут удалены из памяти телефона. Файлы в облаке сохранятся.",
        [
          { text: "Отмена", style: "cancel", onPress: () => resolve(false) },
          { text: "Удалить", style: "destructive", onPress: () => resolve(true) },
        ],
        // Закрытие диалога «Назад» или тапом мимо не должно подвешивать UI (B-12).
        { cancelable: true, onDismiss: () => resolve(false) },
      );
    });
    if (!confirmed) return;

    let deleted = 0;
    let failed = 0;

    // Копии в Pictures/vkCloud удаляем одним пакетным вызовом (P-02):
    // иначе на Android 11+ будет системный диалог на каждый файл.
    // Сравниваем канонические пути: Directory.list() кодирует пробелы и
    // кириллицу, а VK_CLOUD_DIR записан обычной строкой.
    const vkCloudPrefix = `${normalizeLocalUri(VK_CLOUD_DIR)}/`;
    const isVkCloudItem = (uri: string) =>
      normalizeLocalUri(uri).startsWith(vkCloudPrefix);
    const vkCloudItems = toDeleteLocal.filter((m) => isVkCloudItem(m.uri));
    const otherItems = toDeleteLocal.filter((m) => !isVkCloudItem(m.uri));

    if (vkCloudItems.length) {
      try {
        const res = await deleteDownloaded(
          vkCloudItems.map((m) => ({ localUri: m.uri })),
        );
        deleted += res.deleted;
        failed += res.failed;
      } catch {
        failed += vkCloudItems.length;
      }
    }

    // Файлы вне Pictures/vkCloud удаляем через MediaStore, чтобы в системной
    // галерее не оставались битые thumbnail (B-16).
    if (otherItems.length) {
      try {
        const res = await deleteLocalMediaFiles(otherItems.map((m) => m.uri));
        deleted += res.deleted;
        failed += res.failed;
      } catch {
        failed += otherItems.length;
      }
    }

    // Связь local_cloud убираем только у файлов, которых реально больше нет
    // на устройстве: иначе при ошибке файл остался бы без привязки к облаку.
    for (const item of toDeleteLocal) {
      try {
        if (!new File(item.uri).exists) await removeLocalCloudLink(item.uri);
      } catch {}
    }

    scanCacheRef.current.delete(currentPath);
    await readFolder(currentPath, true);
    await loadUploadedLocal();
    if (!mountedRef.current) return;
    setSelectMode(false);
    setSelected(new Set());
    Alert.alert(
      "Готово",
      `Удалено с устройства: ${deleted}${failed ? `, ошибок: ${failed}` : ""}`,
    );
  };

  const relPath =
    currentPath === ROOT_PATH
      ? "Внутренняя память"
      : currentPath.replace(ROOT_PATH, "");

  // Стабильные пропсы FlashList v2: мемоизация extraData/строк/заголовка (P-11).
  const listExtraData = useMemo(
    () => ({ selectMode, selected, cloudMatch }),
    [selectMode, selected, cloudMatch],
  );

  const listHeader = useMemo(
    () =>
      dirs.length > 0 ? (
        <View style={styles.dirsWrap}>
          {dirs.map((d) => (
            <Pressable
              key={d.path}
              style={styles.dirRow}
              onPress={() => navigateTo(d.path)}
            >
              <Ionicons name="folder" size={20} color="#e8b84b" />
              <Text style={styles.dirName} numberOfLines={1}>
                {d.name}
              </Text>
              <Ionicons name="chevron-forward" size={16} color="#5e6b7d" />
            </Pressable>
          ))}
        </View>
      ) : null,
    [dirs, navigateTo],
  );

  const renderMediaItem = useCallback(
    ({ item, index }: { item: MediaEntry; index: number }) => {
      const isSelected = selected.has(item.uri);
      const inCloud = isInCloud(cloudMatch, item);
      return (
        <Pressable
          style={{ width: itemSize, height: itemSize, padding: 1.5 }}
          onPress={() => {
            if (selectMode) toggleItem(item.uri);
            else openMediaViewer(index);
          }}
          onLongPress={() => {
            setSelectMode(true);
            toggleItem(item.uri);
          }}
        >
          <View style={[styles.tile, isSelected && styles.tileSelected]}>
            {item.isVideo ? (
              <View style={styles.videoPlaceholder}>
                <Ionicons name="videocam" size={28} color="#6f86a6" />
                <Text style={styles.videoName} numberOfLines={2}>
                  {item.name}
                </Text>
              </View>
            ) : (
              <Image
                source={{ uri: item.uri }}
                recyclingKey={item.uri}
                cachePolicy="memory-disk"
                style={styles.thumb}
                contentFit="cover"
              />
            )}
            {inCloud ? (
              <View style={styles.cloudMark}>
                <Ionicons name="cloud-done" size={13} color="#fff" />
              </View>
            ) : null}
            {selectMode ? (
              <View
                style={[styles.checkMark, isSelected && styles.checkMarkActive]}
              >
                {isSelected ? (
                  <Ionicons name="checkmark" size={14} color="#fff" />
                ) : null}
              </View>
            ) : null}
            <View style={styles.badge}>
              <Text style={styles.badgeText}>
                {item.isVideo ? "▶ " : ""}
                {formatBytes(item.size)}
              </Text>
            </View>
          </View>
        </Pressable>
      );
    },
    [
      itemSize,
      openMediaViewer,
      selectMode,
      selected,
      toggleItem,
      cloudMatch,
    ],
  );

  return (
    <View style={styles.root}>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.shortcutsBar}
        contentContainerStyle={styles.shortcutsContent}
      >
        {SHORTCUTS.map((sc) => (
          <Pressable
            key={sc.path}
            style={[styles.chip, currentPath === sc.path && styles.chipActive]}
            onPress={() => navigateTo(sc.path)}
          >
            <Text style={styles.chipText}>{sc.label}</Text>
          </Pressable>
        ))}
      </ScrollView>

      <View style={styles.pathBar}>
        {currentPath !== ROOT_PATH ? (
          <Pressable style={styles.upBtn} onPress={goUp}>
            <Ionicons name="arrow-up" size={16} color="#fff" />
          </Pressable>
        ) : null}
        <Text style={styles.pathText} numberOfLines={1}>
          {relPath} ({sortedMedia.length})
        </Text>
        {loadingFolder ? (
          <ActivityIndicator size="small" color="#4ea1ff" />
        ) : null}
        <Pressable style={styles.iconBtn} onPress={cycleSort}>
          <Ionicons name="swap-vertical" size={16} color="#f0f4f8" />
          <Text style={styles.sortTxt}>
            {sortMode === "size"
              ? "Размер"
              : sortMode === "newest"
                ? "Новые"
                : "Имя"}
          </Text>
        </Pressable>
        <Pressable style={styles.iconBtn} onPress={selectTop10NotInCloud}>
          <Ionicons name="checkmark-done" size={16} color="#7cc4ff" />
          <Text style={styles.sortTxt}>Топ 10</Text>
        </Pressable>
      </View>

      {!hasAccess ? (
        <View style={styles.permBox}>
          <Text style={styles.permTxt}>Нет доступа к файлам памяти</Text>
          <Pressable style={styles.btnPrimary} onPress={requestAccess}>
            <Text style={styles.btnTxt}>Выдать доступ</Text>
          </Pressable>
        </View>
      ) : null}

      {error ? <Text style={styles.err}>{error}</Text> : null}

      {uploading ? (
        <View style={styles.progressBox}>
          <ActivityIndicator size="small" color="#4ea1ff" />
          <Text style={styles.progressTxt} numberOfLines={1}>
            {uploadStatus} {uploadPct > 0 ? `· ${uploadPct}%` : ""}
          </Text>
          <Pressable style={styles.stopBtn} onPress={handleStopUpload}>
            <Text style={styles.stopTxt}>Стоп</Text>
          </Pressable>
        </View>
      ) : null}

      <View style={styles.listWrap}>
        <FlashList
          ref={listRef}
          data={sortedMedia}
          numColumns={3}
          contentContainerStyle={
            selectMode && selected.size > 0
              ? styles.listContentSelecting
              : styles.listContent
          }
          keyExtractor={(item) => item.uri}
          extraData={listExtraData}
          ListHeaderComponent={listHeader}
          renderItem={renderMediaItem}
          onScroll={handleListScroll}
          scrollEventThrottle={100}
          ListEmptyComponent={
            !loadingFolder && dirs.length === 0 ? (
              <Text style={styles.empty}>В этой папке нет фото и видео.</Text>
            ) : null
          }
        />
        <ScrollToTopButton
          visible={showScrollTop}
          onPress={scrollToTop}
        />
      </View>

      {selectMode && selected.size > 0 ? (
        <View style={styles.bottomBar}>
          <Text style={styles.bottomTitle} numberOfLines={1}>
            Выбрано: {selected.size} · {formatBytes(selectedBytes)}
          </Text>
          <Pressable
            style={styles.cancelBtn}
            onPress={() => {
              setSelectMode(false);
              setSelected(new Set());
            }}
            disabled={uploading}
          >
            <Text style={styles.btnTxt}>Отмена</Text>
          </Pressable>
          {toDeleteLocal.length > 0 ? (
            <Pressable
              style={[styles.deleteBtn, uploading && styles.btnDisabled]}
              onPress={handleBatchDeleteLocal}
              disabled={uploading}
            >
              <Ionicons name="trash-outline" size={16} color="#fff" />
              <Text style={styles.btnTxt} numberOfLines={1}>
                {`Удалить (${toDeleteLocal.length})`}
              </Text>
            </Pressable>
          ) : null}
          {toUpload.length > 0 ? (
            <Pressable
              style={[styles.uploadBtn, uploading && styles.btnDisabled]}
              onPress={handleUploadSelected}
              disabled={uploading}
            >
              <Ionicons name="cloud-upload" size={16} color="#fff" />
              <Text style={styles.btnTxt} numberOfLines={1}>
                {`В облако (${toUpload.length})`}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: "#0e1116" },
  // Контейнер списка с относительным позиционированием — кнопка «Наверх»
  // лежит поверх плиток в левом верхнем углу контейнера.
  listWrap: { flex: 1, position: "relative" },
  shortcutsBar: { maxHeight: 44 },
  shortcutsContent: { paddingHorizontal: 8, gap: 6, alignItems: "center" },
  chip: {
    backgroundColor: "#1a212d",
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 16,
  },
  chipActive: { backgroundColor: "#2d7ff9" },
  chipText: { color: "#e1e7ef", fontSize: 12 },
  pathBar: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 8,
    paddingBottom: 6,
    gap: 6,
  },
  upBtn: {
    backgroundColor: "#232c3b",
    padding: 7,
    borderRadius: 8,
  },
  pathText: { color: "#c7d1de", fontSize: 13, flex: 1, fontWeight: "600" },
  iconBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    backgroundColor: "#1e2633",
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderRadius: 8,
  },
  sortTxt: { color: "#f0f4f8", fontSize: 12 },
  permBox: {
    margin: 10,
    padding: 12,
    backgroundColor: "#1a212d",
    borderRadius: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  permTxt: { color: "#f0f4f8", fontSize: 13 },
  btnPrimary: {
    backgroundColor: "#2d7ff9",
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
  },
  btnTxt: { color: "#fff", fontSize: 13, fontWeight: "600" },
  err: { color: "#ff7878", paddingHorizontal: 10, paddingBottom: 6 },
  progressBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    backgroundColor: "#162235",
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  progressTxt: { color: "#9ecbff", fontSize: 13, flex: 1 },
  stopBtn: {
    backgroundColor: "#b83535",
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 6,
  },
  stopTxt: { color: "#fff", fontSize: 12, fontWeight: "600" },
  dirsWrap: { paddingHorizontal: 8, paddingBottom: 6 },
  dirRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingVertical: 10,
    paddingHorizontal: 6,
    borderBottomWidth: 1,
    borderBottomColor: "#181e28",
  },
  dirName: { color: "#e5ecf5", fontSize: 14, flex: 1 },
  tile: {
    flex: 1,
    backgroundColor: "#171c26",
    borderRadius: 4,
    overflow: "hidden",
    borderWidth: 2,
    borderColor: "transparent",
  },
  tileSelected: { borderColor: "#4ea1ff" },
  thumb: { width: "100%", height: "100%" },
  videoPlaceholder: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    padding: 6,
    gap: 4,
    backgroundColor: "#141923",
  },
  videoName: { color: "#a5b1c2", fontSize: 10, textAlign: "center" },
  cloudMark: {
    position: "absolute",
    top: 4,
    left: 4,
    backgroundColor: "rgba(38, 155, 75, 0.88)",
    borderRadius: 10,
    padding: 3,
  },
  checkMark: {
    position: "absolute",
    top: 4,
    right: 4,
    width: 20,
    height: 20,
    borderRadius: 10,
    borderWidth: 1.5,
    borderColor: "#fff",
    backgroundColor: "rgba(0,0,0,0.45)",
    justifyContent: "center",
    alignItems: "center",
  },
  checkMarkActive: {
    backgroundColor: "#2d7ff9",
    borderColor: "#2d7ff9",
  },
  badge: {
    position: "absolute",
    bottom: 3,
    right: 3,
    backgroundColor: "rgba(0,0,0,0.68)",
    paddingHorizontal: 5,
    paddingVertical: 2,
    borderRadius: 4,
  },
  badgeText: { color: "#fff", fontSize: 10 },
  empty: {
    color: "#8a96a8",
    textAlign: "center",
    marginTop: 32,
  },
  bottomBar: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
    backgroundColor: "#141820",
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderTopWidth: 1,
    borderTopColor: "#232a36",
    elevation: 8,
  },
  bottomTitle: {
    flex: 1,
    minWidth: 96,
    color: "#f0f4f8",
    fontSize: 13,
    fontWeight: "600",
  },
  cancelBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#263040",
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 8,
  },
  uploadBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    backgroundColor: "#2d7ff9",
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 8,
  },
  deleteBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    backgroundColor: "#c94040",
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 8,
  },
  btnDisabled: { opacity: 0.6 },
  listContent: { paddingBottom: 16 },
  listContentSelecting: { paddingBottom: 120 },
});
