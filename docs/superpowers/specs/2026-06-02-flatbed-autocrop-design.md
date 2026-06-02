# Flatbed auto-crop + deskew (fork feature)

## Problem

Scanning a small item (e.g. a receipt) on the A4 flatbed produces a full-page
image that is mostly empty background. We want the output cropped to just the
item, and straightened if it was placed crooked.

## Scope & intent

- **Fork-only, opt-in, default OFF.** New env `FLATBED_AUTOCROP` (boolean).
- **Flatbed source only.** ADF / multi-page scans are never cropped.
- Intended workflow: scan **lid open** so the surround is dark, giving high
  contrast against the (bright) item for reliable edge detection.
- Not contributed upstream for now (adds an ImageMagick system dependency and is
  an opinionated feature). Lives on top of the `add-et-15000-dialect` branch.

## Approach

ImageMagick, two passes per page (rotation-only deskew is enough — a flatbed item
lies flat, so there's no perspective distortion):

1. **Detect** on a throwaway denoised grayscale copy, hard-**thresholded** to
   black/white, then read the content bounding box via `%@`:
   `magick IN -colorspace Gray -blur 0x<B> -threshold <T>% -format %@ info:`
   An absolute threshold (not a corner-relative `-fuzz`) is essential: the
   lid-open surround is **near-black with a brightness gradient**, not pure black,
   and a relative fuzz leaves the darker-grey regions in. `%@` is read WITHOUT
   `-trim` so the box stays in the ORIGINAL coordinate space.
2. **Crop** the original to that box, deskew, trim the black rotation residue:
   `magick IN -crop <box> +repage -background black -deskew <D>% -fuzz <F>% -trim +repage OUT`

Live-tuned defaults: threshold 50, blur 4, deskew 40, residue-fuzz 30. All
env-overridable (FLATBED_AUTOCROP_THRESHOLD/_BLUR/_DESKEW/_FUZZ).

## Components

- **`src/flatbed-autocrop.ts`** (new) — one clear job: crop+deskew a single JPEG.
  - `buildAutocropArgs(input, output, opts)` — pure arg builder (unit-testable, no I/O).
  - `autocropJpeg(path, opts)` — execs `magick`, returns whether it applied.
  - **Safety net:** parse the result's dimensions; if the crop would keep
    ≥ ~95 % of the page area (nothing meaningful to remove — e.g. a full-page
    document) or ≤ ~8 % (implausible tiny detection), **discard the result and
    keep the original**. A bad detection never destroys a scan.
  - If `magick` is missing or errors, log a warning and keep the original.
- **`src/config.ts`** — `flatbedAutocrop: z.boolean().default(false)` parsed from
  `FLATBED_AUTOCROP` (same env→bool pattern as `diagnoseProtocol`).
- **`src/output-tail.ts`** — `FinalizeSessionArgs` gains `cropFlatbed?: boolean`.
  When true, run `autocropJpeg` over each temp-dir page JPEG **before**
  promote/compose (covers both jpg and pdf actions).
- **`src/scan-session.ts`** — `RunScanSessionOpts` gains `flatbedAutocrop?: boolean`
  and `resolveSource?: (ctx) => "adf" | "flatbed"`. `runFinalize` passes
  `cropFlatbed = flatbedAutocrop === true && resolveSource?.(ctx) === "flatbed"`.
- **`src/esci2/scanner.ts`** — both `runEsci2Scan` and `runEsci2ScanOverPlain`
  pass `flatbedAutocrop` (from session) and `resolveSource: (ctx) => ctx.source`.
- **`src/startup.ts`** — thread `config.flatbedAutocrop` into the esci2 calls.
- **Dockerfile** — `apt-get install -y imagemagick` in the runtime stage
  (node:24-slim is Debian-based).
- Legacy ESC/I path (WF-3620) is intentionally **not** wired (out of scope; the
  target printer is esci2-plain).

## Data flow

```
flatbed scan → per-page JPEGs in temp dir
  → finalizeSession(cropFlatbed=true)
      → autocropJpeg(page) for each page   [skip if safety net trips]
  → promote (jpg) / composePdfFromJpegs (pdf)
  → output dir (Paperless consume) → Paperless
```

## Testing

- `src/flatbed-autocrop.test.ts`:
  - **Always:** `buildAutocropArgs` emits the expected `magick` argv.
  - **Always:** safety-net decision is a pure function of (orig dims, cropped
    dims) — unit-tested across keep/discard thresholds.
  - **Integration (skips if `magick` not on PATH):** synthetic dark canvas with a
    white rotated rectangle → output is smaller (cropped) and the rectangle is
    straightened. Keeps `npm test` green in CI without ImageMagick.

## Validation

Rebuild the fork image on `.80` with `FLATBED_AUTOCROP=true`, scan a real receipt
**lid open**, eyeball the cropped+deskewed PDF in Paperless, tune the fuzz `F`.
