import { describe, it, expect, beforeAll } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import {
  buildDetectArgs,
  buildCropArgs,
  parseTrimBox,
  shouldKeepCrop,
  resolveMagickBinary,
  autocropJpeg,
  DEFAULT_AUTOCROP,
} from "./flatbed-autocrop.js";

const OPTS = { detectThreshold: 50, detectBlur: 4, deskewThreshold: 40, residueFuzz: 30 };

describe("buildDetectArgs", () => {
  it("renders a denoised grayscale copy, thresholds it, and prints the bounding box", () => {
    expect(buildDetectArgs("/in.jpg", OPTS)).toEqual([
      "/in.jpg",
      "-colorspace",
      "Gray",
      "-blur",
      "0x4",
      "-threshold",
      "50%",
      "-format",
      "%@",
      "info:",
    ]);
  });
});

describe("buildCropArgs", () => {
  it("crops the original to the box, deskews, then trims black rotation residue", () => {
    expect(buildCropArgs("/in.jpg", "900x1800+200+150", "/out.jpg", OPTS)).toEqual([
      "/in.jpg",
      "-crop",
      "900x1800+200+150",
      "+repage",
      "-background",
      "black",
      "-deskew",
      "40%",
      "-fuzz",
      "30%",
      "-trim",
      "+repage",
      "/out.jpg",
    ]);
  });
});

describe("parseTrimBox", () => {
  it("accepts a well-formed WxH+X+Y geometry", () => {
    expect(parseTrimBox("900x1800+200+150\n")).toBe("900x1800+200+150");
  });
  it("rejects malformed output", () => {
    expect(parseTrimBox("")).toBeNull();
    expect(parseTrimBox("garbage")).toBeNull();
    expect(parseTrimBox("900x1800")).toBeNull();
  });
  it("rejects absurd overflow dimensions from a degenerate threshold", () => {
    expect(parseTrimBox("18446744073709551616x18446744073709549568+2047+3508")).toBeNull();
  });
});

describe("shouldKeepCrop safety net", () => {
  it("keeps a crop that removes a meaningful border (receipt on a page)", () => {
    expect(shouldKeepCrop({ w: 2481, h: 3506 }, { w: 900, h: 1800 })).toBe(true);
  });
  it("discards a crop that barely changes the page (full-page document)", () => {
    expect(shouldKeepCrop({ w: 2481, h: 3506 }, { w: 2470, h: 3500 })).toBe(false);
  });
  it("discards an implausibly tiny detection", () => {
    expect(shouldKeepCrop({ w: 2481, h: 3506 }, { w: 120, h: 90 })).toBe(false);
  });
  it("discards when original area is degenerate", () => {
    expect(shouldKeepCrop({ w: 0, h: 0 }, { w: 100, h: 100 })).toBe(false);
  });
});

describe("autocropJpeg integration (skips without ImageMagick)", () => {
  let magick: string | null = null;
  let tmp = "";
  beforeAll(async () => {
    magick = await resolveMagickBinary();
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "autocrop-test-"));
  });

  it("crops + straightens a small rotated bright rect on a dark canvas", async () => {
    if (!magick) {
      // ImageMagick not installed (e.g. CI without the system dep) — skip.
      return;
    }
    const W = 800;
    const H = 600;
    const svg = `<svg width="${W}" height="${H}"><rect width="${W}" height="${H}" fill="black"/><g transform="rotate(8 400 300)"><rect x="300" y="150" width="200" height="300" fill="white"/></g></svg>`;
    const input = path.join(tmp, "in.jpg");
    await sharp(Buffer.from(svg)).jpeg().toFile(input);

    const result = await autocropJpeg(input, DEFAULT_AUTOCROP);
    expect(result.applied).toBe(true);

    const meta = await sharp(input).metadata();
    // Clearly cropped down from the full canvas, but not degenerate.
    expect(meta.width).toBeLessThan(W);
    expect(meta.height).toBeLessThan(H);
    expect(meta.width * meta.height).toBeLessThan(0.6 * W * H);
    expect(meta.width).toBeGreaterThan(80);
    expect(meta.height).toBeGreaterThan(80);
  });

  it("leaves a full-canvas image unchanged (safety net keeps original)", async () => {
    if (!magick) return;
    const W = 400;
    const H = 400;
    // Uniform white: nothing to trim → cropped ≈ original → safety net discards.
    const input = path.join(tmp, "full.jpg");
    await sharp({
      create: { width: W, height: H, channels: 3, background: { r: 255, g: 255, b: 255 } },
    })
      .jpeg()
      .toFile(input);
    const before = await sharp(input).metadata();
    const result = await autocropJpeg(input, DEFAULT_AUTOCROP);
    const after = await sharp(input).metadata();
    expect(result.applied).toBe(false);
    expect(after.width).toBe(before.width);
    expect(after.height).toBe(before.height);
  });
});
