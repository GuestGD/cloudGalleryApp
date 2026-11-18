export interface ViewerItem {
  url: string;
  title: string;
  ext: string;
  size: number;
  msgId?: number;
  text?: string;
  isLocal?: boolean;
  filePath?: string;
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
}

export function clearViewerSession(): void {
  currentItems = [];
  currentInitialIndex = 0;
}
