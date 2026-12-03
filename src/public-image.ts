const MAX_BYTES = 5 * 1024 * 1024;
const DRIVE_DOWNLOAD = "drive.usercontent.google.com";
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function isAllowedImageUrl(url: URL): boolean {
  const { hostname } = url;
  return (
    url.protocol === "https:" && !url.username && !url.password && !url.port &&
    (hostname === "drive.google.com" ||
      hostname === DRIVE_DOWNLOAD ||
      hostname === "storage.googleapis.com" ||
      hostname.endsWith(".storage.googleapis.com"))
  );
}

export function parsePublicImageUrl(input: string): URL | null {
  const url = URL.parse(input);
  if (!url || !isAllowedImageUrl(url)) return null;

  const { hostname, pathname, searchParams } = url;
  if (hostname !== "drive.google.com" && hostname !== DRIVE_DOWNLOAD) return url;

  const id = hostname === DRIVE_DOWNLOAD
    ? (pathname === "/download" ? searchParams.get("id") : null)
    : (pathname.match(/^\/file\/d\/([\w-]+)(?:\/(?:view|preview))?\/?$/)?.[1] ??
      (/^\/(?:open|uc)\/?$/.test(pathname) ? searchParams.get("id") : null));
  if (!id || !/^[\w-]+$/.test(id)) return null;

  const download = new URL(`https://${DRIVE_DOWNLOAD}/download`);
  download.searchParams.set("id", id);
  download.searchParams.set("export", "download");
  const resourceKey = searchParams.get("resourcekey");
  if (resourceKey) download.searchParams.set("resourcekey", resourceKey);
  return download;
}

function imageType(bytes: Buffer): string | null {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return "image/png";
  const header = bytes.toString("latin1", 0, 6);
  if (header === "GIF87a" || header === "GIF89a") return "image/gif";
  if (header.startsWith("RIFF") && bytes.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return null;
}

export async function downloadPublicImage(url: URL): Promise<{ image: Buffer; mimetype: string }> {
  const signal = AbortSignal.timeout(20_000);
  let response: Response;
  for (let redirects = 0; ; redirects++) {
    if (!isAllowedImageUrl(url)) {
      throw new Error("Image download redirected to a non-allowed host. Check that the file is publicly downloadable.");
    }
    try {
      response = await fetch(url, { redirect: "manual", signal });
    } catch {
      throw new Error(signal.aborted ? "Image download timed out." : "Image download failed: network error.");
    }
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    await response.body?.cancel();
    if (redirects === 4) throw new Error("Image download exceeded the redirect limit.");
    const location = response.headers.get("location");
    const next = location && URL.parse(location, url);
    if (!next) throw new Error("Image download returned an invalid redirect.");
    url = next;
  }

  if (!response.ok || Number(response.headers.get("content-length")) > MAX_BYTES) {
    await response.body?.cancel();
    if (response.status === 401 || response.status === 403) {
      throw new Error("Image is not publicly downloadable. Check its sharing permissions.");
    }
    if (!response.ok) throw new Error(`Image download failed with HTTP ${response.status}.`);
    throw new Error("Image exceeds the 5 MiB size limit.");
  }
  if (!response.body) throw new Error("Image download returned an empty response.");

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) throw new Error("Image exceeds the 5 MiB size limit.");
      chunks.push(value);
    }
  } catch (error) {
    if (signal.aborted) throw new Error("Image download timed out.");
    throw error;
  } finally {
    if (size > MAX_BYTES) await reader.cancel();
    reader.releaseLock();
  }

  const image = Buffer.concat(chunks, size);
  const mimetype = imageType(image);
  if (!mimetype) {
    throw new Error("Download was not a supported image. Use a public JPEG, PNG, GIF or WebP file.");
  }
  return { image, mimetype };
}
