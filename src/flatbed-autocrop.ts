import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { promisify } from "node:util";
import sharp from "sharp";
import { createLogger } from "./logger.js";

const execFileAsync = promisify(execFile);
const log = createLogger("autocrop");

export interface AutocropOptions {
  /**
   * Detection threshold percent. The denoised grayscale copy is hard-thresholded
   * here: above → white (content), below → black (background). An absolute cut
   * (not a corner-relative fuzz) is what makes detection immune to the lid-open
   * surround being near-black with a brightness gradient rather than pure black.
   */
  detectThreshold: number;
  /** Gaussian blur sigma on the throwaway detection copy — kills sensor noise /
   * light-leak specks. Detection only; never touches output pixels. */
  detectBlur: number;
  /** ImageMagick `-deskew` threshold percent. */
  deskewThreshold: number;
  /** `-fuzz` percent for the post-deskew trim of the black rotation residue. */
  residueFuzz: number;
}

export const DEFAULT_AUTOCROP: AutocropOptions = {
  detectThreshold: 50,
  detectBlur: 4,
  deskewThreshold: 40,
  residueFuzz: 30,
};

/**
 * Fork tuning knobs, read from env so they can be dialed in live (compose env +
 * container restart, no rebuild):
 *   FLATBED_AUTOCROP_THRESHOLD — detection black/white cut %  (default 50)
 *   FLATBED_AUTOCROP_BLUR      — detection blur sigma         (default 4)
 *   FLATBED_AUTOCROP_DESKEW    — deskew threshold %           (default 40)
 *   FLATBED_AUTOCROP_FUZZ      — rotation-residue trim fuzz % (default 30)
 */
export function envAutocropOptions(): AutocropOptions {
  const num = (v: string | undefined, d: number): number => {
    const n = v === undefined ? NaN : Number(v);
    return Number.isFinite(n) ? n : d;
  };
  return {
    detectThreshold: num(process.env.FLATBED_AUTOCROP_THRESHOLD, DEFAULT_AUTOCROP.detectThreshold),
    detectBlur: num(process.env.FLATBED_AUTOCROP_BLUR, DEFAULT_AUTOCROP.detectBlur),
    deskewThreshold: num(process.env.FLATBED_AUTOCROP_DESKEW, DEFAULT_AUTOCROP.deskewThreshold),
    residueFuzz: num(process.env.FLATBED_AUTOCROP_FUZZ, DEFAULT_AUTOCROP.residueFuzz),
  };
}

/**
 * Pure argv (no binary) for PASS 1 — detect the content bounding box. Renders a
 * denoised grayscale copy and asks for the trim bounding box via `%@`, which
 * prints `WxH+X+Y` to stdout. The blur means a few stray bright pixels in the
 * dark surround no longer pin the box to the full page.
 *
 * Note: `%@` is queried WITHOUT applying `-trim`. The pre-trim transforms
 * (`-colorspace`, `-blur`) reset the canvas, so an actual `-trim` would report
 * the box offset relative to the trimmed image (+0+0) and lose its position in
 * the original. `%@` alone reports the box in the ORIGINAL coordinate space,
 * which is what PASS 2's `-crop` needs.
 */
export function buildDetectArgs(input: string, opts: AutocropOptions): string[] {
  return [
    input,
    "-colorspace",
    "Gray",
    "-blur",
    `0x${opts.detectBlur}`,
    "-threshold",
    `${opts.detectThreshold}%`,
    "-format",
    "%@",
    "info:",
  ];
}

/**
 * Pure argv (no binary) for PASS 2 — crop the ORIGINAL to the detected box,
 * straighten, then trim the (black-filled) rotation residue. Crops original
 * pixels, so the denoise from pass 1 never affects output quality.
 */
export function buildCropArgs(
  input: string,
  box: string,
  output: string,
  opts: AutocropOptions,
): string[] {
  return [
    input,
    "-crop",
    box,
    "+repage",
    "-background",
    "black",
    "-deskew",
    `${opts.deskewThreshold}%`,
    "-fuzz",
    `${opts.residueFuzz}%`,
    "-trim",
    "+repage",
    output,
  ];
}

/**
 * Parse ImageMagick `%@` output (`WxH+X+Y`). Returns null if malformed or if the
 * dimensions are absurd (a degenerate threshold can overflow `%@` to a 20-digit
 * value — reject it rather than feed garbage to `-crop`).
 */
export function parseTrimBox(raw: string): string | null {
  const m = raw.trim().match(/^(\d+)x(\d+)\+(\d+)\+(\d+)$/);
  if (!m) return null;
  if (Number(m[1]) > 100000 || Number(m[2]) > 100000) return null;
  return m[0];
}

// Keep the crop only when it removed a meaningful border but not an implausible
// amount: a full-page document trims almost nothing (ratio → 1), and a spurious
// detection collapses to a sliver (ratio → 0). Either way, keep the original.
const KEEP_MAX_RATIO = 0.95;
const KEEP_MIN_RATIO = 0.08;

export function shouldKeepCrop(
  orig: { w: number; h: number },
  cropped: { w: number; h: number },
): boolean {
  const origArea = orig.w * orig.h;
  if (origArea <= 0) return false;
  const ratio = (cropped.w * cropped.h) / origArea;
  return ratio >= KEEP_MIN_RATIO && ratio <= KEEP_MAX_RATIO;
}

let cachedBinary: string | null | undefined;

/** Returns "magick", "convert", or null if ImageMagick isn't installed. Cached. */
export async function resolveMagickBinary(): Promise<string | null> {
  if (cachedBinary !== undefined) return cachedBinary;
  for (const bin of ["magick", "convert"]) {
    try {
      await execFileAsync(bin, ["-version"]);
      cachedBinary = bin;
      return bin;
    } catch {
      // not this one — try the next
    }
  }
  cachedBinary = null;
  return null;
}

export interface AutocropResult {
  applied: boolean;
  reason?: string;
}

/**
 * Crop + deskew a flatbed page JPEG in place. Never throws and never destroys
 * the input: if ImageMagick is missing, a pass fails, the box is unparseable, or
 * the safety net rejects the result, the original file is left untouched.
 */
export async function autocropJpeg(
  jpegPath: string,
  opts: AutocropOptions = envAutocropOptions(),
): Promise<AutocropResult> {
  const binary = await resolveMagickBinary();
  if (!binary) {
    log.warn(
      "FLATBED_AUTOCROP enabled but ImageMagick (magick/convert) not found — leaving scan uncropped",
    );
    return { applied: false, reason: "imagemagick-missing" };
  }
  const tmpOut = `${jpegPath}.autocrop`;
  try {
    const origMeta = await sharp(jpegPath).metadata();
    const orig = { w: origMeta.width ?? 0, h: origMeta.height ?? 0 };

    const { stdout } = await execFileAsync(binary, buildDetectArgs(jpegPath, opts));
    const box = parseTrimBox(stdout);
    if (box === null) {
      log.debug(`autocrop skipped — could not detect a content box (got "${stdout.trim()}")`);
      return { applied: false, reason: "no-box" };
    }

    await execFileAsync(binary, buildCropArgs(jpegPath, box, tmpOut, opts));
    const cropMeta = await sharp(tmpOut).metadata();
    const cropped = { w: cropMeta.width ?? 0, h: cropMeta.height ?? 0 };
    if (!shouldKeepCrop(orig, cropped)) {
      await fs.rm(tmpOut, { force: true });
      log.debug(
        `autocrop skipped — ${orig.w}x${orig.h} → ${cropped.w}x${cropped.h} (box ${box}) outside keep range`,
      );
      return { applied: false, reason: "safety-net" };
    }
    await fs.rename(tmpOut, jpegPath);
    log.info(`autocrop applied — ${orig.w}x${orig.h} → ${cropped.w}x${cropped.h} (box ${box})`);
    return { applied: true };
  } catch (err) {
    await fs.rm(tmpOut, { force: true }).catch(() => undefined);
    const msg = err instanceof Error ? err.message : String(err);
    log.warn(`autocrop failed (${msg}) — leaving scan uncropped`);
    return { applied: false, reason: "error" };
  }
}
