/** Предел длины имени по UTF-8 байтам: суффикс `_doc...` тоже должен влезть в 255 (B-19). */
export const MAX_FILE_NAME_BYTES = 180;

const EXT_RE = /\.([a-z0-9]{1,10})$/i;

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

/** Расширение из имени файла в нижнем регистре (без точки) или "". */
export function extFromName(name: string): string {
  const match = String(name ?? "").match(EXT_RE);
  return match ? match[1].toLowerCase() : "";
}

/** jpg и jpeg — один и тот же формат, иначе получится photo.jpeg.jpg. */
function canonicalExt(ext: string): string {
  const value = (ext || "").toLowerCase();
  return value === "jpeg" ? "jpg" : value;
}

/** Оставляет в расширении только безопасные символы (без точки). */
function cleanExtension(ext: string | undefined): string {
  return String(ext ?? "")
    .replace(/[^a-z0-9]/gi, "")
    .toLowerCase();
}

/**
 * Безопасное имя файла с ОБЯЗАТЕЛЬНЫМ расширением.
 *
 * Android MediaStore (createAssetAsync) отклоняет файл без расширения:
 * «Could not get the file's extension». Поэтому расширение никогда не
 * отбрасывается, даже если оно уже есть в названии документа.
 *
 * `#` и `%` заменяются на `_`, а не удаляются: иначе `Uri.parse()` на Android
 * обрезает путь по `#`, а `MimeTypeMap.getFileExtensionFromUrl()` не может
 * декодировать `%` и возвращает пустое расширение.
 */
export function getSafeDownloadName(title: string, ext?: string): string {
  const cleanExt = cleanExtension(ext);
  const base =
    String(title ?? "")
      .replace(/[\x00-\x1f\x7f]/g, "")
      .replace(/[\\/:*?"<>|]/g, "_")
      .replace(/[#%]/g, "_")
      .trim()
      .replace(/^\.+/, "")
      .trim()
      .replace(/[.\s]+$/, "") || "file";

  // Расширение берём из аргумента, иначе — из самого названия.
  const tailExt = extFromName(base);
  const effectiveExt = cleanExt || tailExt;
  const sameExt =
    !!effectiveExt &&
    !!tailExt &&
    canonicalExt(tailExt) === canonicalExt(effectiveExt);

  // В имени всегда остаётся ровно одно расширение — это требование MediaStore.
  // Если в названии уже было другое расширение, оно заменяется, а не
  // дублируется (`photo.jpg` + `png` → `photo.png`, а не `photo.jpg.png`).
  let stem = tailExt ? base.slice(0, base.length - tailExt.length - 1) : base;
  stem = stem.replace(/[.\s]+$/g, "");

  const suffix = effectiveExt ? `.${sameExt ? tailExt : effectiveExt}` : "";
  const maxStemBytes = Math.max(1, MAX_FILE_NAME_BYTES - utf8ByteLength(suffix));
  stem = truncateUtf8(stem, maxStemBytes)
    .trim()
    .replace(/^\.+/, "")
    .replace(/[.\s]+$/, "")
    .trim();
  if (!stem) stem = "file";
  if (utf8ByteLength(stem) > maxStemBytes) {
    stem = truncateUtf8(stem, maxStemBytes) || "file";
  }

  return `${stem}${suffix}`;
}

/**
 * Старые версии приложения могли сохранить в cloud_downloads имя без
 * расширения. Такой файл не откроется и не скачается заново, поэтому
 * повреждённое имя не переиспользуется: если у актуального названия/типа
 * документа есть расширение, имя пересобирается из него.
 */
export function repairDownloadName(stored: string, fallback: string): string {
  const clean = String(stored ?? "").trim();
  if (!clean) return fallback;
  if (extFromName(clean)) return clean;
  // В сохранённом имени расширения нет — оно заведомо повреждено.
  // Берём имя, уже собранное из названия и типа документа.
  return extFromName(fallback) ? fallback : clean;
}
