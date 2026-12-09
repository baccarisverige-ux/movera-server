import sharp from "sharp";
import { contract } from "../contract/contract.js";
import { badRequest } from "../http/errors.js";

/**
 * v0.18.211 (contract.json#homeCards.image; Fable fixes J "Server images"): the Home card picture pipeline, owned by
 * Home cards and reused by PROMOTIONS. The bytes decide the type (never the name or the part's header); a picture over
 * the pixel cap is refused from its header before anything is decoded; the copy is always re-encoded to webp at the
 * fixed card box (3:4 at 3x, cover-cropped), with no EXIF, GPS, ICC or XMP (sharp writes no metadata unless asked), and
 * its quality is lowered until it is about 120 KB.
 */
type ImageRules = {
  in: { mediaTypes: string[]; maxBytes: number; maxPixels: number };
  out: { mediaType: string; width: number; height: number; targetBytes: number; maxBytes: number };
};
export const IMAGE = (contract as unknown as { homeCards: { image: ImageRules } }).homeCards.image;

export type CardPicture = { bytes: Buffer; width: number; height: number; mediaType: string };

/** The type the bytes really are (jpeg, png or webp), or null. */
export function sniffImage(bytes: Buffer): "image/jpeg" | "image/png" | "image/webp" | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
}

const SHARP_FORMAT: Record<string, string> = { "image/jpeg": "jpeg", "image/png": "png", "image/webp": "webp" };
const QUALITIES = [82, 74, 66, 58, 50, 42, 36];

/** The stored copy of an upload, or 400 image_too_big / image_bad_type / image_too_many_pixels. */
export async function cardPicture(bytes: Buffer, truncated = false): Promise<CardPicture> {
  if (truncated || bytes.length > IMAGE.in.maxBytes) throw badRequest(`The picture is larger than ${Math.round(IMAGE.in.maxBytes / 1024 / 1024)} MB.`, "image_too_big");
  const kind = sniffImage(bytes);
  if (kind === null || !IMAGE.in.mediaTypes.includes(kind)) throw badRequest("Send a JPEG, PNG or WebP picture.", "image_bad_type");
  const input = { limitInputPixels: IMAGE.in.maxPixels, failOn: "error" as const, animated: false };
  let width: number | undefined;
  let height: number | undefined;
  try {
    // The header only: nothing is decoded yet.
    const meta = await sharp(bytes, { ...input, limitInputPixels: false }).metadata();
    if (meta.format !== SHARP_FORMAT[kind]) throw new Error("format");
    width = meta.width;
    height = meta.height;
  } catch {
    throw badRequest("The picture could not be read.", "image_bad_type");
  }
  if (!width || !height) throw badRequest("The picture could not be read.", "image_bad_type");
  if (width * height > IMAGE.in.maxPixels) throw badRequest(`The picture is larger than ${IMAGE.in.maxPixels / 1_000_000} megapixels.`, "image_too_many_pixels");
  const { width: w, height: h, targetBytes, maxBytes } = IMAGE.out;
  let out: Buffer | undefined;
  try {
    // rotate() applies the camera's orientation first, then the orientation tag is gone with the rest of the metadata.
    const base = sharp(bytes, input).rotate().resize(w, h, { fit: "cover", position: "centre" });
    for (const quality of QUALITIES) {
      out = await base.clone().webp({ quality, effort: 4, smartSubsample: true }).toBuffer();
      if (out.length <= targetBytes) break;
    }
  } catch {
    throw badRequest("The picture could not be read.", "image_bad_type");
  }
  if (out === undefined || out.length > maxBytes) throw badRequest("The picture is too detailed to store small enough.", "image_too_big");
  return { bytes: out, width: w, height: h, mediaType: IMAGE.out.mediaType };
}
