export const PHOTO_EXTS = new Set([
  "jpg",
  "jpeg",
  "png",
  "webp",
  "heic",
  "heif",
  "gif",
]);

export const VIDEO_EXTS = new Set([
  "mp4",
  "mov",
  "mkv",
  "avi",
  "3gp",
  "webm",
]);

export const ARCHIVE_EXTS = new Set([
  "zip",
  "rar",
  "7z",
  "tar",
  "gz",
  "bz2",
  "xz",
]);

export const DOC_EXTS = new Set([
  "txt",
  "md",
  "pdf",
  "doc",
  "docx",
  "xls",
  "xlsx",
  "ppt",
  "pptx",
  "csv",
  "rtf",
  "odt",
  "ods",
  "odp",
  "epub",
  "fb2",
  "json",
  "xml",
  "log",
]);

export const AUDIO_EXTS = new Set([
  "mp3",
  "wav",
  "ogg",
  "flac",
  "aac",
  "m4a",
  "opus",
]);

export type FileIoniconName =
  | "image-outline"
  | "videocam"
  | "archive-outline"
  | "document-text-outline"
  | "musical-notes-outline"
  | "document-outline";

export function fileIconForExt(ext: string): FileIoniconName {
  const e = (ext || "").toLowerCase().replace(/^\./, "");
  if (PHOTO_EXTS.has(e)) return "image-outline";
  if (VIDEO_EXTS.has(e)) return "videocam";
  if (ARCHIVE_EXTS.has(e)) return "archive-outline";
  if (DOC_EXTS.has(e)) return "document-text-outline";
  if (AUDIO_EXTS.has(e)) return "musical-notes-outline";
  return "document-outline";
}