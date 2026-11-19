/**
 * Единая нормализация локальных file:// URI.
 *
 * Новый expo-file-system отдаёт %-кодированные пути (`%20`, кириллица), а
 * MediaStore и legacy-API — обычные. Без приведения к одному виду одинаковые
 * файлы считаются разными, и приложение теряет связь «локальная копия ↔ облако».
 */
export const FILE_SCHEME = "file://";

export function toFileUri(uri: string): string {
  if (!uri) return "";
  if (uri.startsWith(FILE_SCHEME)) return uri;
  if (uri.startsWith("/")) return `${FILE_SCHEME}${uri}`;
  return uri;
}

/**
 * Декодирует только корректные %XX-последовательности. Одиночный `%` в имени
 * файла (например, «100%.jpg») не должен превращаться в исключение.
 */
function decodePercentSequences(text: string): string {
  return text.replace(/(?:%[0-9a-f]{2})+/gi, (chunk) => {
    try {
      return decodeURIComponent(chunk);
    } catch {
      return chunk;
    }
  });
}

/** file:// URI в едином (декодированном) виде; content:// и ph:// не трогаем. */
export function normalizeLocalUri(uri: string): string {
  if (!uri) return "";
  const fileUri = toFileUri(String(uri).trim());
  if (!fileUri.startsWith(FILE_SCHEME)) return fileUri;
  return decodePercentSequences(fileUri);
}

/** Путь без схемы file:// — для сравнения папок и извлечения имени. */
export function toLocalPath(uri: string): string {
  const normalized = normalizeLocalUri(uri);
  return normalized.startsWith(FILE_SCHEME)
    ? normalized.slice(FILE_SCHEME.length)
    : normalized;
}

/**
 * Ключ для сравнения локальных URI: декодирует %-последовательности,
 * схлопывает повторные слэши и убирает хвостовой слэш. Для не-file схем
 * (content://, ph://) возвращает URI без изменений.
 */
export function localUriKey(uri: string): string {
  const normalized = normalizeLocalUri(uri);
  if (!normalized.startsWith(FILE_SCHEME)) return normalized;
  const path = normalized
    .slice(FILE_SCHEME.length)
    .replace(/\/{2,}/g, "/")
    .replace(/\/+$/, "");
  return path ? `${FILE_SCHEME}${path}` : "";
}
