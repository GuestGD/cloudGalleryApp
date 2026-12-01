import { Ionicons } from "@expo/vector-icons";
import { FlashList, FlashListRef } from "@shopify/flash-list";
import * as Application from "expo-application";
import { Directory, File } from "expo-file-system";
import * as LegacyFS from "expo-file-system/legacy";
import { Image } from "expo-image";
import * as IntentLauncher from "expo-intent-launcher";
import { useFocusEffect, useRouter } from "expo-router";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  AppState,
  BackHandler,
  Linking,
  NativeScrollEvent,
  NativeSyntheticEvent,
  PermissionsAndroid,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  ViewInstance,
} from "react-native";
import ScrollToTopButton from "../../components/ScrollToTopButton";
import SortMenuModal, {
  formatSortButtonLabel,
  type SortAnchor,
  type SortDirection,
  type SortField,
} from "../../components/SortMenuModal";
import { runPool } from "../../lib/concurrency";
import {
  getCloudDocNameIndex,
  getCloudDocSizeIndex,
  getDownloadedLocalMap,
  getUploadedLocalMap,
  loadSettings,
  removeLocalCloudLink,
  type DownloadedLocalRef,
} from "../../lib/db";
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
import {
  cancelLocalUpload,
  clearLocalUrisUploading,
  ensureUploadPrivacyConfirmed,
  getActiveUploadsMap,
  isLocalUploadCancelled,
  markLocalUrisUploading,
  subscribeActiveUploads,
  uploadLocalMediaItem,
} from "../../lib/upload";
import { PHOTO_EXTS, VIDEO_EXTS, fileIconForExt } from "../../lib/fileKinds";
import {
  ensureVideoThumbnailForLocalFile,
  getCachedVideoThumbUri,
  initVideoThumbnailCache,
  makeLocalVideoThumbKey,
  subscribeVideoThumb,
} from "../../lib/videoThumbnail";
import { setViewerSession } from "../../lib/viewerStore";
import { FloodControlError, formatBytes } from "../../lib/vk";
import {
  getFolderStatsFast,
  hasAllFilesAccessNative,
  listDirectoryFast,
  listFilesRecursiveFast,
  type FolderStatsResult,
} from "../../lib/folderStats";

const ROOT_PATH = "/storage/emulated/0";
/** Идентификатор пакета для системного диалога «Все файлы» (B-21). */
const APP_PACKAGE =
  Application.applicationId ?? "com.anonymous.CloudGalleryApp";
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
  isPhoto: boolean;
}

/** Legacy-папка прошлых версий: оставлена только для read-only распознавания. */
const LEGACY_VK_UPLOADED_DIR = `${ROOT_PATH}/Pictures/vkUploaded`;

const SHORTCUTS = [
  { label: "Корень", path: ROOT_PATH },
  { label: "Camera", path: `${ROOT_PATH}/DCIM/Camera` },
  { label: "Pictures", path: `${ROOT_PATH}/Pictures` },
  { label: "Download", path: `${ROOT_PATH}/Download` },
  { label: "vkCloud", path: `${ROOT_PATH}/Pictures/vkCloud` },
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

  // На Android 11+ первоисточник истины — Environment.isExternalStorageManager()
  // через нативный модуль. Если нативного метода нет (старая сборка),
  // fallback на проверку записи через expo-file-system.
  const nativeAccess = await hasAllFilesAccessNative();
  if (nativeAccess !== null) return nativeAccess;
  return canWriteToVkCloudDir(true);
}

function getExt(name: string): string {
  const idx = name.lastIndexOf(".");
  return idx >= 0 ? name.slice(idx + 1).toLowerCase() : "";
}

type UploadedLocalMap = Map<
  string,
  { size: number; mtime: number; docKey: string; msgId: number }
>;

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

/**
 * Статистика папки: количество файлов, суммарный размер и сколько файлов уже
 * есть в облаке.
 */
/** Элемент объединённого списка FlashList: папка или медиа-файл. */
type DeviceListRow =
  | { kind: "dir"; dir: DirEntry }
  | { kind: "media"; item: MediaEntry; mediaIndex: number };

const MAX_DIR_DEPTH = 32;

function formatFilesCount(count: number): string {
  const mod100 = count % 100;
  const mod10 = count % 10;
  if (mod100 >= 11 && mod100 <= 19) return `${count} файлов`;
  if (mod10 === 1) return `${count} файл`;
  if (mod10 >= 2 && mod10 <= 4) return `${count} файла`;
  return `${count} файлов`;
}

function parentFolderPathFromUri(uri: string): string {
  const path = toLocalPath(uri).replace(/\/+$/, "");
  const idx = path.lastIndexOf("/");
  return idx > 0 ? path.slice(0, idx) : ROOT_PATH;
}

/**
 * Рекурсивно собирает все не-скрытые файлы внутри папки (или только статистику).
 * Системные/ограниченные подпапки (Android/data и т.п.) пропускаются через
 * try/catch, циклы и предельная глубина отсекаются, UI-поток разгружается
 * через yieldToUi каждые 80 обработанных файлов.
 */
async function collectDirFilesRecursive(
  rootDirUri: string,
  rootDirPath: string,
  shouldStop?: () => boolean,
): Promise<MediaEntry[]> {
  // --- Быстрый нативный путь: 1 вызов моста вместо рекурсивного JS-обхода ---
  const nativeFiles = await listFilesRecursiveFast(rootDirPath, MAX_DIR_DEPTH);
  if (shouldStop?.()) return [];
  if (nativeFiles !== null) {
    const result: MediaEntry[] = [];
    for (let i = 0; i < nativeFiles.length; i++) {
      if (shouldStop?.()) return [];
      const f = nativeFiles[i];
      const ext = getExt(f.name);
      result.push({
        name: f.name,
        path: f.path,
        uri: f.uri,
        ext,
        size: Math.max(0, Number(f.size) || 0),
        mtimeSec: Math.max(0, Math.floor(Number(f.mtimeSec) || 0)),
        isVideo: VIDEO_EXTS.has(ext),
        isPhoto: PHOTO_EXTS.has(ext),
      });
      // Периодически отдаём управление UI-потоку только при очень больших массивах.
      if (i % 500 === 0) await yieldToUi();
    }
    return result;
  }

  // ---------- Fallback: старый JS-обход (если нативного модуля нет) ----------
  const result: MediaEntry[] = [];
  const visited = new Set<string>();
  const stack: { uri: string; path: string; depth: number }[] = [
    { uri: rootDirUri, path: rootDirPath.replace(/\/+$/, ""), depth: 0 },
  ];
  let processed = 0;

  while (stack.length > 0) {
    if (shouldStop?.()) break;
    const current = stack.pop()!;
    const key = localUriKey(current.uri);
    if (!key || visited.has(key) || current.depth > MAX_DIR_DEPTH) continue;
    visited.add(key);

    let entries: (Directory | File)[];
    try {
      const dir = new Directory(current.uri);
      if (!dir.exists) continue;
      entries = dir.list();
    } catch {
      continue;
    }

    for (const item of entries) {
      if (shouldStop?.()) break;
      if (++processed % 80 === 0) await yieldToUi();
      if (item.name.startsWith(".")) continue;

      if (item instanceof Directory) {
        stack.push({
          uri: item.uri,
          path: `${current.path}/${item.name}`,
          depth: current.depth + 1,
        });
      } else if (item instanceof File) {
        try {
          if (!item.exists) continue;
          const ext = getExt(item.name);
          const syncStat = readFileStatSync(item);
          let size = 0;
          let mtimeSec = 0;
          if (syncStat) {
            size = syncStat.size;
            mtimeSec = syncStat.mtimeSec;
          } else {
            const info = await LegacyFS.getInfoAsync(item.uri);
            if (shouldStop?.()) break;
            if (!info.exists) continue;
            const raw = Number(info.modificationTime ?? 0);
            mtimeSec = raw > 1e12 ? Math.floor(raw / 1000) : Math.floor(raw);
            size = Number(info.size ?? 0);
          }
          result.push({
            name: item.name,
            path: `${current.path}/${item.name}`,
            uri: item.uri,
            ext,
            size,
            mtimeSec,
            isVideo: VIDEO_EXTS.has(ext),
            isPhoto: PHOTO_EXTS.has(ext),
          });
        } catch {}
      }
    }
  }

  return result;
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

type CloudFilter = "all" | "not_in_cloud" | "in_cloud";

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
}

/**
 * Служебные папки приложения: Pictures/vkCloud (скачанное из облака) и
 * legacy Pictures/vkUploaded (оставшаяся от прошлых версий).
 */
function isServiceFolderFile(uri: string): boolean {
  const path = toLocalPath(uri).replace(/\/+$/, "");
  const dirs = [VK_CLOUD_DIR, LEGACY_VK_UPLOADED_DIR]
    .map((dir) => toLocalPath(dir).replace(/\/+$/, ""))
    .filter(Boolean);
  return dirs.some((dir) => path === dir || path.startsWith(`${dir}/`));
}

/** Суффикс добавлялся при переносе в папку выгрузки прошлых версий. */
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
  const byName = isServiceFolderFile(item.uri)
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
  if (!isServiceFolderFile(item.uri)) return null;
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

const LocalVideoThumb = memo(function LocalVideoThumb({
  uri,
  name,
  size,
  mtimeSec,
}: {
  uri: string;
  name: string;
  size: number;
  mtimeSec: number;
}) {
  const cacheKey = makeLocalVideoThumbKey(uri, size, mtimeSec);
  const [asyncThumb, setAsyncThumb] = useState<{
    key: string;
    uri: string;
  } | null>(null);
  const [failedState, setFailedState] = useState<{
    key: string;
    uri: string;
  } | null>(null);

  const thumbUri =
    getCachedVideoThumbUri(cacheKey) ??
    (asyncThumb?.key === cacheKey ? asyncThumb.uri : null);
  const failed =
    failedState?.key === cacheKey && failedState.uri === thumbUri;

  useEffect(() => {
    const unsub = subscribeVideoThumb(cacheKey, (nextUri) => {
      setAsyncThumb({ key: cacheKey, uri: nextUri });
    });
    if (!getCachedVideoThumbUri(cacheKey)) {
      void ensureVideoThumbnailForLocalFile(uri, cacheKey);
    }
    return unsub;
  }, [uri, cacheKey]);

  if (thumbUri && !failed) {
    return (
      <Image
        source={{ uri: thumbUri }}
        recyclingKey={uri}
        cachePolicy="memory-disk"
        style={styles.thumb}
        contentFit="cover"
        onError={() => setFailedState({ key: cacheKey, uri: thumbUri })}
      />
    );
  }

  return (
    <View style={styles.videoPlaceholder}>
      <Ionicons name="videocam" size={28} color="#6f86a6" />
      <Text style={styles.videoName} numberOfLines={2}>
        {name}
      </Text>
    </View>
  );
});

export default function DeviceTabScreen() {
  const router = useRouter();
  const { width } = useWindowDimensions();
  const itemSize = Math.floor((width - 8) / 3);
  const scanIdRef = useRef(0);
  // Защита от обновлений состояния после размонтирования экрана (B-27).
  const mountedRef = useRef(true);
  // Реф FlashList для мгновенной прокрутки в начало по кнопке «Наверх».
  const listRef = useRef<FlashListRef<DeviceListRow>>(null);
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
  // Активные выгрузки из единого реестра (lib/upload): canonical URI → прогресс 0..1.
  const [uploadingUris, setUploadingUris] = useState<Map<string, number>>(
    new Map(),
  );

  // Имя файла может отличаться от URI в учёте скачиваний — индексируем копии
  // по фактическому имени, чтобы метка «в облаке» не зависела от формата URI.
  const downloadedByName = useMemo(() => {
    const map: DownloadedNameMap = new Map();
    for (const ref of downloadedLocal.values()) {
      const name = String(ref.fileName ?? "")
        .trim()
        .toLowerCase();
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
    }),
    [uploadedLocal, downloadedLocal, downloadedByName, cloudNameIndex, cloudSizeIndex],
  );
  const [sortField, setSortField] = useState<SortField>("size");
  const [sortDir, setSortDir] = useState<SortDirection>("desc");
  const [cloudFilter, setCloudFilter] = useState<CloudFilter>("all");
  const [sortMenuOpen, setSortMenuOpen] = useState(false);
  const [sortAnchor, setSortAnchor] = useState<SortAnchor | null>(null);
  const sortBtnRef = useRef<ViewInstance | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [selectMode, setSelectMode] = useState(false);
  const [selectedDirs, setSelectedDirs] = useState<Set<string>>(new Set());
  const [selectedDirMedia, setSelectedDirMedia] = useState<MediaEntry[]>([]);
  const [resolvingSelectedDirs, setResolvingSelectedDirs] = useState(false);
  const [hasAccess, setHasAccess] = useState(true);
  const [loadingFolder, setLoadingFolder] = useState(false);
  const [error, setError] = useState("");
  const [dirStats, setDirStats] = useState<Map<string, FolderStatsResult>>(
    new Map(),
  );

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
  // Статистика папок (размер/количество/в облаке), ключ — путь папки.
  const dirStatsCacheRef = useRef<Map<string, FolderStatsResult>>(new Map());
  // LIFO-очередь видимых папок, которым нужен подсчёт статистики.
  const pendingDirsRef = useRef<DirEntry[]>([]);
  // Пути папок, которые сейчас видны на экране (для проверки актуальности очереди).
  const visibleDirPathsRef = useRef<Set<string>>(new Set());
  // Признак того, что воркер подсчёта статистики сейчас занят.
  const dirStatsWorkerRunningRef = useRef(false);
  // Время последнего запуска подсчёта (для задержки ~200 мс).
  const dirStatsLastScanRef = useRef(0);
  // Счётчики выделения для синхронизации selectMode между файлами и папками
  // без лишних рендеров.
  const selectedCountRef = useRef(selected.size);
  const selectedDirsCountRef = useRef(selectedDirs.size);

  // Счётчики выделения читаются в обработчиках (setSelected.setSelectedDirs
  // апдейтеры), где состояние уже неактуально — синхронизируем refs после
  // рендера, так как доступ к ref.current во время рендера запрещён.
  useEffect(() => {
    selectedCountRef.current = selected.size;
  });
  useEffect(() => {
    selectedDirsCountRef.current = selectedDirs.size;
  });

  const clearSelection = useCallback(() => {
    setSelectMode(false);
    setSelected(new Set());
    setSelectedDirs(new Set());
    setSelectedDirMedia([]);
  }, []);

  const toggleItem = useCallback((uri: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(uri)) next.delete(uri);
      else next.add(uri);
      if (next.size === 0 && selectedDirsCountRef.current === 0) {
        setSelectMode(false);
      }
      return next;
    });
  }, []);

  const toggleDir = useCallback((dirPath: string) => {
    setSelectedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      if (next.size === 0 && selectedCountRef.current === 0) {
        setSelectMode(false);
      }
      return next;
    });
  }, []);

  useEffect(() => {
    currentPathRef.current = currentPath;
  }, [currentPath]);

  useEffect(() => {
    mountedRef.current = true;
    void initVideoThumbnailCache();
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadUploadedLocal = useCallback(async () => {
    const [map, downloaded, cloudNames, cloudSizes] = await Promise.all([
      getUploadedLocalMap(),
      getDownloadedLocalMap(),
      getCloudDocNameIndex(),
      getCloudDocSizeIndex(),
    ]);
    if (!mountedRef.current) return;
    setUploadedLocal(map);
    setDownloadedLocal(downloaded);
    setCloudNameIndex(cloudNames);
    setCloudSizeIndex(cloudSizes);
  }, []);

  const scanFolder = useCallback(
    async (targetPath: string, myScanId: number, background = false) => {
      // Устаревшим считается и «старый» скан, и скан другой папки:
      // последний вызов должен соответствовать текущему пути (B-07).
      const isStale = () =>
        !mountedRef.current ||
        scanIdRef.current !== myScanId ||
        currentPathRef.current !== targetPath;

      // --- Быстрый нативный путь: 1 вызов моста вместо list() + new File + stat на каждый файл ---
      const nativeRes = await listDirectoryFast(targetPath);
      if (isStale()) return;
      if (nativeRes !== null) {
        if (!nativeRes.exists) {
          setDirs([]);
          setMedia([]);
          if (!background) {
            setError(`Папка не найдена: ${targetPath}`);
            setLoadingFolder(false);
          }
          return;
        }
        const basePath = targetPath.replace(/\/+$/, "");
        const nextDirs: DirEntry[] = nativeRes.dirs
          .map((d) => ({
            name: d.name,
            path: `${basePath}/${d.name}`,
            uri: d.uri,
          }))
          .sort((a, b) => a.name.localeCompare(b.name));
        setDirs(nextDirs);
        setHasAccess(true);

        const nextMedia: MediaEntry[] = nativeRes.files.map((f) => {
          const ext = getExt(f.name);
          return {
            name: f.name,
            path: `${basePath}/${f.name}`,
            uri: f.uri,
            ext,
            size: Math.max(0, Number(f.size) || 0),
            mtimeSec: Math.max(0, Math.floor(Number(f.mtimeSec) || 0)),
            isVideo: VIDEO_EXTS.has(ext),
            isPhoto: PHOTO_EXTS.has(ext),
          };
        });
        setMedia(nextMedia);
        folderCacheSet(scanCacheRef.current, targetPath, {
          dirs: nextDirs,
          media: nextMedia,
        });
        if (!background) setLoadingFolder(false);
        return;
      }

      // ---------- Fallback: старый JS-путь (если нативного модуля нет) ----------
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
          if (item.name.startsWith(".")) continue;
          const ext = getExt(item.name);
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
                isPhoto: PHOTO_EXTS.has(c.ext),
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
              isPhoto: PHOTO_EXTS.has(c.ext),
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
      if (forceRescan) {
        dirStatsCacheRef.current.clear();
        setDirStats(new Map());
      }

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

  // При возврате из системных настроек Android (или при разворачивании приложения)
  // на уже открытой вкладке «Устройство» useFocusEffect может не сработать —
  // пересканируем текущую папку, если доступа ещё нет.
  useEffect(() => {
    const sub = AppState.addEventListener("change", (nextAppState) => {
      if (nextAppState === "active" && mountedRef.current && !hasAccess) {
        void readFolder(currentPathRef.current, true);
      }
    });
    return () => sub.remove();
  }, [hasAccess, readFolder]);

  // Подписка на единый реестр выгрузок: плитки показывают индикатор и
  // блокируются, а по завершении фоновой одиночной выгрузки (из ViewerScreen)
  // пересканируем открытую папку, чтобы файл получил зелёное облачко.
  useEffect(() => {
    const unsub = subscribeActiveUploads(
      () => {
        setUploadingUris(getActiveUploadsMap());
      },
      async (info) => {
        if (info.cancelled) return;
        // Фоновые одиночные выгрузки обрабатываем только когда не идёт
        // пакетная выгрузка на этой вкладке (она обновит статусы сама).
        if (!mountedRef.current || uploadingRef.current) return;
        await loadUploadedLocal();
        if (!mountedRef.current) return;
        if (!info.ok && info.error) {
          if (info.error instanceof FloodControlError) {
            Alert.alert(
              "Лимит ВК (100 сообщений за раз)",
              "Отправь любое сообщение (хоть '.') в чат группы ВК и повтори загрузку. Уже загруженные файлы остаются в очереди и отправятся при следующем запуске.",
            );
          } else {
            Alert.alert(
              "Ошибка загрузки",
              info.error instanceof Error
                ? info.error.message
                : String(info.error),
            );
          }
        } else if (info.ok) {
          // Итоговое уведомление после одиночной выгрузки показываем уже после
          // обновления статусов облака.
          Alert.alert("Загрузка завершена", "Загружено: 1\nОшибок: 0");
        }
      },
    );
    return () => unsub();
  }, [loadUploadedLocal]);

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
    pendingDirsRef.current = [];
    visibleDirPathsRef.current = new Set();
    clearSelection();
    setShowScrollTop(false);
    setDirs([]);
    setMedia([]);
    setCurrentPath(path);
  }, [clearSelection]);

  const goUp = useCallback(() => {
    if (selectMode) {
      clearSelection();
      return true;
    }
    if (currentPath === ROOT_PATH) return false;
    const parent =
      currentPath.slice(0, currentPath.lastIndexOf("/")) || ROOT_PATH;
    navigateTo(parent.length < ROOT_PATH.length ? ROOT_PATH : parent);
    return true;
  }, [currentPath, navigateTo, selectMode, clearSelection]);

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
      await readFolder(currentPathRef.current, true);
    } catch (e: any) {
      setError(e?.message ?? String(e));
    }
  };

  const sortedMedia = useMemo(() => {
    const list = [...media];
    const dir = sortDir === "asc" ? 1 : -1;
    if (sortField === "size") {
      return list.sort(
        (a, b) => (a.size - b.size) * dir || a.name.localeCompare(b.name),
      );
    }
    if (sortField === "date") {
      return list.sort(
        (a, b) =>
          (a.mtimeSec - b.mtimeSec) * dir || a.name.localeCompare(b.name),
      );
    }
    return list.sort((a, b) => a.name.localeCompare(b.name) * dir);
  }, [media, sortField, sortDir]);

  const { visibleMedia, inCloudCount, notInCloudCount } = useMemo(() => {
    let inCloud = 0;
    const filtered: MediaEntry[] = [];
    for (const item of sortedMedia) {
      const itemInCloud = isInCloud(cloudMatch, item);
      if (itemInCloud) inCloud++;
      if (
        cloudFilter === "all" ||
        (cloudFilter === "in_cloud" && itemInCloud) ||
        (cloudFilter === "not_in_cloud" && !itemInCloud)
      ) {
        filtered.push(item);
      }
    }
    return {
      visibleMedia: filtered,
      inCloudCount: inCloud,
      notInCloudCount: sortedMedia.length - inCloud,
    };
  }, [sortedMedia, cloudMatch, cloudFilter]);

  // Объединённый список для FlashList: папки в начале, затем медиа-файлы.
  // Папки виртуализируются —_renderятся только когда попадают в зону видимости.
  const listData = useMemo<DeviceListRow[]>(() => {
    const rows: DeviceListRow[] = [];
    for (const dir of dirs) {
      rows.push({ kind: "dir", dir });
    }
    for (let i = 0; i < visibleMedia.length; i++) {
      rows.push({ kind: "media", item: visibleMedia[i], mediaIndex: i });
    }
    return rows;
  }, [dirs, visibleMedia]);

  const changeCloudFilter = useCallback((next: CloudFilter) => {
    setCloudFilter(next);
    clearSelection();
  }, [clearSelection]);

  // Производные списки считаются один раз на изменение выделения (P-14).
  // В выделение попадают и файлы из выделенных папок (без дублей по ключу URI).
  const selectedMedia = useMemo(() => {
    const byKey = new Map<string, MediaEntry>();
    for (const m of visibleMedia) {
      if (selected.has(m.uri)) byKey.set(localUriKey(m.uri), m);
    }
    for (const m of selectedDirMedia) {
      const k = localUriKey(m.uri);
      if (!byKey.has(k)) byKey.set(k, m);
    }
    return Array.from(byKey.values());
  }, [visibleMedia, selected, selectedDirMedia]);

  const selectedBytes = useMemo(
    () => selectedMedia.reduce((acc, m) => acc + m.size, 0),
    [selectedMedia],
  );

  const toUpload = useMemo(
    () => selectedMedia.filter((m) => !isInCloud(cloudMatch, m)),
    [selectedMedia, cloudMatch],
  );
  const toDeleteLocal = useMemo(
    () => selectedMedia.filter((m) => isInCloud(cloudMatch, m)),
    [selectedMedia, cloudMatch],
  );

  const openSortMenu = useCallback(() => {
    const btn = sortBtnRef.current;
    if (btn) {
      btn.measureInWindow((x, y, w, h) => {
        // Геометрия кнопки уходит в SortMenuModal, там clamping от краёв экрана.
        setSortAnchor({ buttonRect: { x, y, w, h } });
        setSortMenuOpen(true);
      });
      return;
    }
    // Fallback: привязка к верхней панели, clamping — внутри модалки.
    setSortAnchor({ buttonRect: { x: 0, y: 96, w: 0, h: 0 } });
    setSortMenuOpen(true);
  }, []);

  const handleChangeSort = useCallback(
    (field: SortField, dir: SortDirection) => {
      setSortField(field);
      setSortDir(dir);
    },
    [],
  );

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

  // Асинхронно собираем файлы внутри выделенных папок (с защитой от отмены).
  // setTimeout вызывает setState не синхронно в теле эффекта.
  useEffect(() => {
    let cancelled = false;

    const timer = setTimeout(() => {
      if (selectedDirs.size === 0) {
        setSelectedDirMedia([]);
        setResolvingSelectedDirs(false);
        return;
      }
      setResolvingSelectedDirs(true);

      const chosenDirs = dirs.filter((d) => selectedDirs.has(d.path));
      (async () => {
        const collected: MediaEntry[] = [];
        for (const d of chosenDirs) {
          if (cancelled) return;
          const items = await collectDirFilesRecursive(
            d.uri,
            d.path,
            () => cancelled,
          );
          collected.push(...items);
        }
        if (!cancelled && mountedRef.current) {
          setSelectedDirMedia(collected);
          setResolvingSelectedDirs(false);
        }
      })();
    }, 0);

    return () => {
      clearTimeout(timer);
      cancelled = true;
    };
  }, [selectedDirs, dirs]);

  const selectNext10 = useCallback(() => {
    if (uploading || uploadingRef.current) return;
    const candidates = visibleMedia.filter(
      (m) => !uploadingUris.has(localUriKey(m.uri)),
    );
    if (!candidates.length) return;

    setSelectMode(true);
    setSelected((prev) => {
      const nextBatch = candidates
        .filter((m) => !prev.has(m.uri))
        .slice(0, 10);
      if (!nextBatch.length) return prev;
      const next = new Set(prev);
      for (const item of nextBatch) next.add(item.uri);
      return next;
    });
  }, [visibleMedia, uploading, uploadingUris]);

  const openMediaViewer = useCallback(
    (index: number) => {
      setViewerSession(
        visibleMedia.map((m) => ({
          url: m.uri,
          title: m.name,
          ext: m.ext,
          size: m.size,
          isLocal: true,
          filePath: m.path,
          inCloud: isInCloud(cloudMatch, m),
          mtimeSec: m.mtimeSec,
          stableKey: m.uri,
        })),
        index,
      );
      router.push("/viewer");
    },
    [cloudMatch, router, visibleMedia],
  );

  const handleStopUpload = () => {
    stopUploadRef.current = true;
  };

  const handleUploadSelected = async () => {
    const chosen = selectedMedia;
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


    if (!(await ensureUploadPrivacyConfirmed())) return;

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
      clearSelection();

      // Помечаем все выгружаемые файлы в реестре синхронно — плитки сразу
      // получают индикатор и блокируются от открытия/выделения.
      markLocalUrisUploading(
        chosen.filter((m) => !isInCloud(cloudMatch, m)).map((m) => m.uri),
      );

      // Единый конвейер: загрузка в Docs (2 потока) → отправка в чат (сериально через chatMutex).
      await runPool(
        chosen,
        2,
        async (item) => {
          try {
            if (stopUploadRef.current || isLocalUploadCancelled(item.uri)) {
              clearLocalUrisUploading([item.uri]);
              return;
            }

            // «Уже в облаке»: подтверждённая выгрузка (local_cloud), точная
            // скачанная копия или файл из служебной папки, однозначно
            // найденный в индексе облака. Переносим только файлы с реальной
            // записью local_cloud — у остальных новый путь привязывать не к чему.
            if (isInCloud(cloudMatch, item)) {
              skipped++;
              bumpProgress(item.name, " (уже в облаке)");
              return;
            }

            if (mountedRef.current) {
              setUploadStatus(
                `Выгрузка: ${uploadDoneRef.current} / ${chosen.length} · ${item.name}`,
              );
            }

            const result = await uploadLocalMediaItem(
              {
                uri: item.uri,
                name: item.name,
                ext: item.ext,
                size: item.size,
                mtimeSec: item.mtimeSec,
                folderPath: parentFolderPathFromUri(item.uri),
              },
              s,
              {
                keepRegistryLock: true,
                shouldStop: () => stopUploadRef.current,
                onProgress: (frac) => {
                  if (!mountedRef.current) return;
                  const now = Date.now();
                  if (frac === 1 || now - lastUploadProgressUpdate >= 200) {
                    lastUploadProgressUpdate = now;
                    setUploadPct(Math.round(frac * 100));
                  }
                },
              },
            );

            if (result.cancelled) {
              clearLocalUrisUploading([item.uri]);
              return;
            }
            ok++;
            bumpProgress(item.name);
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
        clearSelection();
      }
      // Файлы остаются на своих местах: достаточно обновить связи из БД без
      // повторного сканирования папки с диска.
      await loadUploadedLocal();

      // Статистика папок могла устареть после выгрузки — сбрасываем кэш,
      // чтобы пересчиталась при следующем отображении/сканировании.
      dirStatsCacheRef.current.clear();
      if (mountedRef.current) setDirStats(new Map());

      // Снимаем блокировку с выгруженных плиток после обновления статусов
      // облака и перед финальным алертом.
      clearLocalUrisUploading(chosen.map((m) => m.uri));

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
    if (toDeleteLocal.length === 0 && selectedDirs.size === 0) return;
    const confirmed = await new Promise<boolean>((resolve) => {
      Alert.alert(
        "Удалить с устройства?",
        "Выбранные файлы будут удалены из памяти телефона. Файлы в облаке сохранятся.",
        [
          { text: "Отмена", style: "cancel", onPress: () => resolve(false) },
          {
            text: "Удалить",
            style: "destructive",
            onPress: () => resolve(true),
          },
        ],
        // Закрытие диалога «Назад» или тапом мимо не должно подвешивать UI (B-12).
        { cancelable: true, onDismiss: () => resolve(false) },
      );
    });
    if (!confirmed) return;

    // Если выделены папки, предупреждаем: удалятся только файлы, уже есть в
    // облаке; невыгруженные файлы и непустые папки останутся на устройстве.
    if (selectedDirs.size > 0 && selectedMedia.length > toDeleteLocal.length) {
      const confirmedDirs = await new Promise<boolean>((resolve) => {
        Alert.alert(
          "Удалить только загруженные файлы?",
          `Будут удалены только файлы, уже сохранённые в облаке (${toDeleteLocal.length}).\nНевыгруженные файлы (${selectedMedia.length - toDeleteLocal.length}) и непустые папки останутся на устройстве.`,
          [
            { text: "Отмена", style: "cancel", onPress: () => resolve(false) },
            {
              text: "Удалить",
              style: "destructive",
              onPress: () => resolve(true),
            },
          ],
          { cancelable: true, onDismiss: () => resolve(false) },
        );
      });
      if (!confirmedDirs) return;
    }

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

    // Выбранные папки удаляем, если они опустели — от самых глубоких к корневым.
    if (selectedDirs.size > 0) {
      const dirsToRemove = [...dirs]
        .filter((d) => selectedDirs.has(d.path))
        .sort((a, b) => b.path.length - a.path.length);
      for (const d of dirsToRemove) {
        try {
          const dir = new Directory(d.uri);
          if (dir.exists && dir.list().length === 0) {
            dir.delete();
          }
        } catch {}
      }
    }

    scanCacheRef.current.delete(currentPath);
    dirStatsCacheRef.current.clear();
    await readFolder(currentPath, true);
    await loadUploadedLocal();
    if (!mountedRef.current) return;
    clearSelection();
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
    () => ({ selectMode, selected, selectedDirs, cloudMatch, uploadingUris, uploading, dirStats }),
    [selectMode, selected, selectedDirs, cloudMatch, uploadingUris, uploading, dirStats],
  );

  const renderDirRow = useCallback(
    (dir: DirEntry) => {
      const isDirSelected = selectedDirs.has(dir.path);
      const stat = dirStats.get(dir.path);
      const isSystemAndroid =
        dir.path === `${ROOT_PATH}/Android`;

      if (isSystemAndroid) {
        return (
          <Pressable
            key={dir.path}
            style={[styles.dirRow, isDirSelected && styles.dirRowSelected]}
            onPress={() => {
              if (uploading || uploadingRef.current) return;
              if (selectMode) toggleDir(dir.path);
              else navigateTo(dir.path);
            }}
            onLongPress={() => {
              if (uploading || uploadingRef.current) return;
              setSelectMode(true);
              toggleDir(dir.path);
            }}
          >
            <Ionicons name="folder" size={22} color="#e8b84b" />
            <View style={styles.dirTextWrap}>
              <Text style={styles.dirName} numberOfLines={1}>
                {dir.name}
              </Text>
              <Text style={styles.dirMeta} numberOfLines={1}>
                Системная папка
              </Text>
            </View>
            {selectMode ? (
              <View style={[styles.dirCheckMark, isDirSelected && styles.checkMarkActive]}>
                {isDirSelected ? (
                  <Ionicons name="checkmark" size={14} color="#fff" />
                ) : null}
              </View>
            ) : (
              <Ionicons name="chevron-forward" size={16} color="#5e6b7d" />
            )}
          </Pressable>
        );
      }

      if (!stat) {
        return (
          <Pressable
            key={dir.path}
            style={[styles.dirRow, isDirSelected && styles.dirRowSelected]}
            onPress={() => {
              if (uploading || uploadingRef.current) return;
              if (selectMode) toggleDir(dir.path);
              else navigateTo(dir.path);
            }}
            onLongPress={() => {
              if (uploading || uploadingRef.current) return;
              setSelectMode(true);
              toggleDir(dir.path);
            }}
          >
            <Ionicons name="folder" size={22} color="#e8b84b" />
            <View style={styles.dirTextWrap}>
              <Text style={styles.dirName} numberOfLines={1}>
                {dir.name}
              </Text>
              <Text style={styles.dirMeta} numberOfLines={1}>…</Text>
            </View>
            {selectMode ? (
              <View style={[styles.dirCheckMark, isDirSelected && styles.checkMarkActive]}>
                {isDirSelected ? (
                  <Ionicons name="checkmark" size={14} color="#fff" />
                ) : null}
              </View>
            ) : (
              <Ionicons name="chevron-forward" size={16} color="#5e6b7d" />
            )}
          </Pressable>
        );
      }

      return (
        <Pressable
          key={dir.path}
          style={[styles.dirRow, isDirSelected && styles.dirRowSelected]}
          onPress={() => {
            if (uploading || uploadingRef.current) return;
            if (selectMode) toggleDir(dir.path);
            else navigateTo(dir.path);
          }}
          onLongPress={() => {
            if (uploading || uploadingRef.current) return;
            setSelectMode(true);
            toggleDir(dir.path);
          }}
        >
          <Ionicons name="folder" size={22} color="#e8b84b" />
          <View style={styles.dirTextWrap}>
            <Text style={styles.dirName} numberOfLines={1}>
              {dir.name}
            </Text>
            <Text style={styles.dirMeta} numberOfLines={1}>
              {stat.filesCount === 0
                ? "Пустая папка"
                : `${stat.partial ? "> " : ""}${formatFilesCount(
                    stat.filesCount,
                  )} · ${stat.partial ? "> " : ""}${formatBytes(
                    stat.totalBytes,
                  )}`}
            </Text>
          </View>
          {selectMode ? (
            <View style={[styles.dirCheckMark, isDirSelected && styles.checkMarkActive]}>
              {isDirSelected ? (
                <Ionicons name="checkmark" size={14} color="#fff" />
              ) : null}
            </View>
          ) : (
            <Ionicons name="chevron-forward" size={16} color="#5e6b7d" />
          )}
        </Pressable>
      );
    },
    [selectedDirs, dirStats, selectMode, toggleDir, navigateTo, uploading, uploadingRef],
  );

  // ---------- LIFO-очередь подсчёта статистики только видимых папок ----------

  /** Последовательный воркер LIFO-очереди (concurrency = 1). */
  const drainDirStatsQueue = useCallback(async (): Promise<void> => {
    if (dirStatsWorkerRunningRef.current) return;
    dirStatsWorkerRunningRef.current = true;

    try {
      while (pendingDirsRef.current.length > 0) {
        const dir = pendingDirsRef.current.pop();
        if (!dir) continue;

        const activePath = currentPathRef.current.replace(/\/+$/, "");
        if (parentFolderPathFromUri(dir.path) !== activePath) continue;
        if (!visibleDirPathsRef.current.has(dir.path)) continue;
        if (dirStatsCacheRef.current.has(dir.path)) continue;

        const now = Date.now();
        const elapsed = now - dirStatsLastScanRef.current;
        if (elapsed < 200) {
          await new Promise((resolve) =>
            setTimeout(resolve, 200 - elapsed),
          );
        }

        const activeAfterWait = currentPathRef.current.replace(/\/+$/, "");
        if (parentFolderPathFromUri(dir.path) !== activeAfterWait) continue;
        if (!visibleDirPathsRef.current.has(dir.path)) continue;

        try {
          const stats = await getFolderStatsFast(dir.uri, {
            maxFiles: 10_000,
            maxTimeMs: 700,
          });
          dirStatsLastScanRef.current = Date.now();

          const activeAfterScan = currentPathRef.current.replace(/\/+$/, "");
          if (parentFolderPathFromUri(dir.path) !== activeAfterScan) continue;
          if (!visibleDirPathsRef.current.has(dir.path)) continue;

          dirStatsCacheRef.current.set(dir.path, stats);
          setDirStats((prev) => {
            const next = new Map(prev);
            next.set(dir.path, stats);
            return next;
          });
        } catch {
          // Ошибка подсчёта одной папки не ломает очередь.
        }
      }
    } finally {
      dirStatsWorkerRunningRef.current = false;
    }
  }, []);

  /** Ставит видимые папки в очередь на подсчёт статистики. */
  const onViewableItemsChanged = useCallback(
    ({ viewableItems }: { viewableItems: { item: DeviceListRow }[] }) => {
      const visibleDirs: DirEntry[] = [];
      const visiblePaths = new Set<string>();

      for (const { item } of viewableItems) {
        if (item.kind === "dir") {
          visibleDirs.push(item.dir);
          visiblePaths.add(item.dir.path);
        }
      }
      visibleDirPathsRef.current = visiblePaths;

      for (const dir of visibleDirs) {
        if (dir.path === `${ROOT_PATH}/Android`) continue;
        if (dirStatsCacheRef.current.has(dir.path)) continue;
        if (pendingDirsRef.current.some((d) => d.path === dir.path)) continue;
        pendingDirsRef.current.push(dir);
      }

      void drainDirStatsQueue();
    },
    [drainDirStatsQueue],
  );

  /** Засеивает очередь первыми видимыми папками после появления dirs. */
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;

    if (dirs.length > 0 && currentPath !== ROOT_PATH) {
      timer = setTimeout(() => {
        for (let i = 0; i < Math.min(8, dirs.length); i++) {
          const dir = dirs[i];
          if (dir.path === `${ROOT_PATH}/Android`) continue;
          if (dirStatsCacheRef.current.has(dir.path)) continue;
          if (pendingDirsRef.current.some((d) => d.path === dir.path)) continue;
          pendingDirsRef.current.push(dir);
        }
        void drainDirStatsQueue();
      }, 200);
    }

    return () => {
      if (timer) clearTimeout(timer);
    };
  }, [dirs, currentPath, drainDirStatsQueue]);

  const renderMediaItem = useCallback(
    ({ item, index }: { item: MediaEntry; index: number }) => {
      const isSelected = selected.has(item.uri);
      const inCloud = isInCloud(cloudMatch, item);
      const uploadFrac = uploadingUris.get(localUriKey(item.uri));
      const isUploadingItem = uploadFrac !== undefined;
      return (
        <Pressable
          style={{ width: itemSize, height: itemSize, padding: 1.5 }}
          onPress={() => {
            if (isUploadingItem) return;
            if (selectMode && !uploading && !uploadingRef.current)
              toggleItem(item.uri);
            else openMediaViewer(index);
          }}
          onLongPress={() => {
            if (isUploadingItem || uploading || uploadingRef.current) return;
            setSelectMode(true);
            toggleItem(item.uri);
          }}
        >
          <View style={[styles.tile, isSelected && styles.tileSelected]}>
            {item.isVideo ? (
              <LocalVideoThumb
                uri={item.uri}
                name={item.name}
                size={item.size}
                mtimeSec={item.mtimeSec}
              />
            ) : item.isPhoto ? (
              <Image
                source={{ uri: item.uri }}
                recyclingKey={item.uri}
                cachePolicy="memory-disk"
                style={styles.thumb}
                contentFit="cover"
              />
            ) : (
              <View style={styles.videoPlaceholder}>
                <Ionicons
                  name={fileIconForExt(item.ext)}
                  size={28}
                  color="#6f86a6"
                />
                {item.ext ? (
                  <Text style={styles.fileExtLabel}>
                    .{item.ext.toUpperCase()}
                  </Text>
                ) : null}
                <Text style={styles.videoName} numberOfLines={2}>
                  {item.name}
                </Text>
              </View>
            )}
            {isUploadingItem && (
              <View style={styles.tileUploadOverlay}>
                <Pressable
                  style={styles.tileCancelBtn}
                  hitSlop={8}
                  onPress={(e) => {
                    e.stopPropagation();
                    void cancelLocalUpload(item.uri);
                  }}
                >
                  <Ionicons name="close" size={14} color="#fff" />
                </Pressable>
                <ActivityIndicator size="small" color="#fff" />
                {uploadFrac > 0 ? (
                  <Text style={styles.tileUploadPct}>
                    {Math.round(uploadFrac * 100)}%
                  </Text>
                ) : null}
              </View>
            )}
            {!isUploadingItem && inCloud ? (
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
      uploadingUris,
      uploading,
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
          {relPath} ({visibleMedia.length})
        </Text>
        {loadingFolder ? (
          <ActivityIndicator size="small" color="#4ea1ff" />
        ) : null}
        <Pressable
          ref={sortBtnRef}
          style={styles.iconBtn}
          onPress={openSortMenu}
        >
          <Ionicons name="swap-vertical" size={16} color="#f0f4f8" />
          <Text style={styles.sortTxt}>{formatSortButtonLabel(sortField)}</Text>
          <Ionicons
            name={sortDir === "asc" ? "arrow-up" : "arrow-down"}
            size={13}
            color="#7cc4ff"
          />
        </Pressable>
        <Pressable
          style={[styles.iconBtn, uploading && { opacity: 0.5 }]}
          onPress={selectNext10}
          disabled={uploading}
        >
          <Ionicons name="checkmark-done" size={16} color="#7cc4ff" />
          <Text style={styles.sortTxt}>+10</Text>
        </Pressable>
      </View>

      <View style={styles.filterBar}>
        <Pressable
          style={[styles.chip, cloudFilter === "all" && styles.chipActive]}
          onPress={() => changeCloudFilter("all")}
        >
          <Text style={styles.chipText}>Все ({sortedMedia.length})</Text>
        </Pressable>
        <Pressable
          style={[styles.chip, cloudFilter === "not_in_cloud" && styles.chipActive]}
          onPress={() => changeCloudFilter("not_in_cloud")}
        >
          <Text style={styles.chipText}>
            Не в облаке ({notInCloudCount})
          </Text>
        </Pressable>
        <Pressable
          style={[styles.chip, cloudFilter === "in_cloud" && styles.chipActive]}
          onPress={() => changeCloudFilter("in_cloud")}
        >
          <Text style={styles.chipText}>В облаке ({inCloudCount})</Text>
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
          data={listData}
          numColumns={3}
          contentContainerStyle={
            !uploading &&
            selectMode &&
            (selected.size > 0 || selectedDirs.size > 0)
              ? styles.listContentSelecting
              : styles.listContent
          }
          keyExtractor={(row) =>
            row.kind === "dir" ? `dir:${row.dir.path}` : `file:${row.item.uri}`
          }
          extraData={listExtraData}
          getItemType={(row) => row.kind}
          overrideItemLayout={(_layout, row: DeviceListRow) => {
            _layout.span = row.kind === "dir" ? 3 : 1;
          }}
          renderItem={({ item }) => {
            if (item.kind === "dir") {
              return renderDirRow(item.dir);
            }
            return renderMediaItem({ item: item.item, index: item.mediaIndex });
          }}
          onScroll={handleListScroll}
          scrollEventThrottle={100}
          viewabilityConfig={{ itemVisiblePercentThreshold: 10 }}
          onViewableItemsChanged={onViewableItemsChanged}
          ListEmptyComponent={
            !loadingFolder && listData.length === 0 ? (
              <Text style={styles.empty}>
                {sortedMedia.length > 0
                  ? "Нет файлов для выбранного фильтра."
                  : "В этой папке нет файлов."}
              </Text>
            ) : null
          }
        />
        <ScrollToTopButton visible={showScrollTop} onPress={scrollToTop} />
      </View>

      {!uploading &&
      selectMode &&
      (selected.size > 0 || selectedDirs.size > 0) ? (
        <View style={styles.bottomBar}>
          <Text style={styles.bottomTitle} numberOfLines={1}>
            {selectedDirs.size > 0
              ? selected.size > 0
                ? `Папок: ${selectedDirs.size}, файлов: ${selected.size} (всего ${selectedMedia.length}) · ${formatBytes(selectedBytes)}`
                : `Папок: ${selectedDirs.size} · ${formatFilesCount(selectedMedia.length)} · ${formatBytes(selectedBytes)}`
              : `Выбрано: ${selected.size} · ${formatBytes(selectedBytes)}`}
          </Text>
          {resolvingSelectedDirs ? (
            <ActivityIndicator size="small" color="#4ea1ff" />
          ) : null}
          <Pressable
            style={styles.cancelBtn}
            onPress={() => clearSelection()}
            disabled={uploading || resolvingSelectedDirs}
          >
            <Text style={styles.btnTxt}>Отмена</Text>
          </Pressable>
          {toDeleteLocal.length > 0 ? (
            <Pressable
              style={[
                styles.deleteBtn,
                (uploading || resolvingSelectedDirs) && styles.btnDisabled,
              ]}
              onPress={handleBatchDeleteLocal}
              disabled={uploading || resolvingSelectedDirs}
            >
              <Ionicons name="trash-outline" size={16} color="#fff" />
              <Text style={styles.btnTxt} numberOfLines={1}>
                {`Удалить (${toDeleteLocal.length})`}
              </Text>
            </Pressable>
          ) : null}
          {toUpload.length > 0 ? (
            <Pressable
              style={[
                styles.uploadBtn,
                (uploading || resolvingSelectedDirs) && styles.btnDisabled,
              ]}
              onPress={handleUploadSelected}
              disabled={uploading || resolvingSelectedDirs}
            >
              <Ionicons name="cloud-upload" size={16} color="#fff" />
              <Text style={styles.btnTxt} numberOfLines={1}>
                {`В облако (${toUpload.length})`}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      <SortMenuModal
        visible={sortMenuOpen}
        anchor={sortAnchor}
        sortField={sortField}
        sortDir={sortDir}
        onChangeSort={handleChangeSort}
        onClose={() => setSortMenuOpen(false)}
      />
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
  filterBar: {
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
  dirRowSelected: { backgroundColor: "rgba(45, 127, 249, 0.12)" },
  dirTextWrap: { flex: 1, minWidth: 0 },
  dirMeta: { color: "#a5b1c2", fontSize: 12 },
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
  tileUploadOverlay: {
    ...StyleSheet.absoluteFill,
    backgroundColor: "rgba(0, 0, 0, 0.55)",
    justifyContent: "center",
    alignItems: "center",
    zIndex: 10,
  },
  tileUploadPct: {
    color: "#fff",
    fontSize: 10,
    fontWeight: "600",
    marginTop: 6,
  },
  tileCancelBtn: {
    position: "absolute",
    top: 4,
    left: 4,
    width: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: "rgba(0, 0, 0, 0.7)",
    justifyContent: "center",
    alignItems: "center",
    zIndex: 20,
  },
  fileExtLabel: {
    color: "#7cc4ff",
    fontSize: 10,
    fontWeight: "700",
  },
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
  dirCheckMark: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: "rgba(255, 255, 255, 0.06)",
    alignItems: "center",
    justifyContent: "center",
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
