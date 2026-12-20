const MIME_TO_IMAGE_EXT: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
};

const KNOWN_IMAGE_EXT_RE = /\.(png|jpe?g|webp)$/i;

export function alignImageFilenameWithMime(
  filename: string,
  mimeType?: string,
): string {
  const normalizedMime = mimeType?.split(";")[0]?.trim().toLowerCase() ?? "";
  const targetExt = MIME_TO_IMAGE_EXT[normalizedMime];
  if (!targetExt) {
    return filename;
  }
  if (KNOWN_IMAGE_EXT_RE.test(filename)) {
    return filename.replace(KNOWN_IMAGE_EXT_RE, targetExt);
  }
  return `${filename}${targetExt}`;
}
