export interface ViewerItem {
  url: string;
  title: string;
  ext: string;
  size: number;
  msgId?: number;
  /** doc_key облачного документа — идентичность вместо имени файла. */
  docKey?: string;
  text?: string;
  isLocal?: boolean;
  filePath?: string;
  /** Локальная копия (file://), если файл уже скачан с облака — приоритетный источник просмотра. */
  localUri?: string;
  /** Прямая CDN-ссылка на миниатюру (placeholder во время загрузки оригинала). */
  previewUrl?: string;
  /** Признак, что локальный файл уже присутствует в облаке. */
  inCloud?: boolean;
  /** Дата изменения файла (сек), для выгрузки прямо из просмотра. */
  mtimeSec?: number;
  /** Стабильный ключ слайда, чтобы перенос файла после выгрузки не сбрасывал просмотр. */
  stableKey?: string;
  /** Размеры из preview VK: показываются в «Свойствах» без скачивания (P-09). */
  width?: number;
  height?: number;
}

let currentItems: ViewerItem[] = [];
let currentInitialIndex = 0;

export function setViewerSession(
  items: ViewerItem[],
  initialIndex: number,
): void {
  currentItems = items;
  currentInitialIndex = Math.max(0, Math.min(initialIndex, items.length - 1));
}

export function getViewerSession(): {
  items: ViewerItem[];
  initialIndex: number;
} {
  return { items: currentItems, initialIndex: currentInitialIndex };
}

export function removeViewerItemByMsgId(msgId: number): void {
  currentItems = currentItems.filter((item) => item.msgId !== msgId);
  currentInitialIndex = Math.max(
    0,
    Math.min(currentInitialIndex, currentItems.length - 1),
  );
}

/**
 * Синхронизирует сохранённую сессию с тем, что реально показано на экране
 * (B-25): после удаления слайда стор не должен расходиться с viewer.
 */
export function setViewerItems(items: ViewerItem[]): void {
  currentItems = items;
  currentInitialIndex = Math.max(
    0,
    Math.min(currentInitialIndex, items.length - 1),
  );
}

export function clearViewerSession(): void {
  currentItems = [];
  currentInitialIndex = 0;
}
