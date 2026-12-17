/** Video MIME detection shared by the generation download path and artifact storage. */

export const VIDEO_MIME_EXTENSIONS: Readonly<Record<string, string>> = {
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov"
};

const EXTENSION_MIMES: Readonly<Record<string, string>> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime"
};

function looksLikeText(buffer: Buffer): boolean {
  const head = buffer.subarray(0, 16).toString("utf8").trimStart().toLowerCase();
  return head.startsWith("<!doctype") || head.startsWith("<html") || head.startsWith("<") || head.startsWith("{");
}

function declaredVideoMime(declared?: string | null): string | null {
  const normalized = declared?.split(";")[0]?.trim().toLowerCase() ?? "";
  return normalized in VIDEO_MIME_EXTENSIONS ? normalized : null;
}

function sniffVideoMime(buffer: Buffer): string | null {
  // ISO Base Media File Format: bytes 4..7 are `ftyp`, the brand follows.
  if (buffer.length >= 12 && buffer.toString("latin1", 4, 8) === "ftyp") {
    const brand = buffer.toString("latin1", 8, 12);
    return brand === "qt  " ? "video/quicktime" : "video/mp4";
  }
  // EBML header used by WebM/Matroska.
  if (buffer.length >= 4 && buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) {
    return "video/webm";
  }
  return null;
}

function urlVideoMime(url?: string | null): string | null {
  if (!url) return null;
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    const dot = pathname.lastIndexOf(".");
    if (dot < 0) return null;
    return EXTENSION_MIMES[pathname.slice(dot)] ?? null;
  } catch {
    return null;
  }
}

/**
 * Identifies the video MIME of downloaded bytes. A declared `video/*` type wins unless the
 * payload is plainly text (an error page served with the wrong header); otherwise magic bytes
 * and the URL extension decide.
 */
export function detectVideoMime(
  buffer: Buffer,
  options: { declared?: string | null; url?: string | null } = {}
): string | null {
  if (!buffer.length) return null;
  const declared = declaredVideoMime(options.declared);
  if (declared) return looksLikeText(buffer) ? null : declared;
  const sniffed = sniffVideoMime(buffer);
  if (sniffed) return sniffed;
  if (looksLikeText(buffer)) return null;
  return urlVideoMime(options.url);
}
