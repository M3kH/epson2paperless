import fs from "node:fs";
import path from "node:path";
import { createLogger } from "./logger.js";
import {
  generateFilename,
  writeOutputFile,
  promoteTempPagesToOutput,
  sortedPageFiles,
} from "./output.js";
import { composePdfFromJpegs } from "./pdf.js";
import { uploadAllToPaperless, type PaperlessUploadOptions } from "./paperless-upload.js";
import { autocropJpeg } from "./flatbed-autocrop.js";

const log = createLogger("output-tail");

export interface FinalizeSessionArgs {
  sessionTempDir: string;
  outputDir: string;
  sessionTs: Date;
  action: "jpg" | "pdf";
  backPageIndices: number[];
  paperless: PaperlessUploadOptions | undefined;
  /**
   * When true, crop+deskew each page in place before promote/compose. Set only
   * for flatbed scans when FLATBED_AUTOCROP is enabled; never for ADF. The crop
   * is self-protecting — a bad detection leaves the page untouched.
   */
  cropFlatbed?: boolean;
}

/** Crop + deskew every `page_NN.jpg` in the temp dir, in place. */
async function autocropPages(sessionTempDir: string): Promise<void> {
  const pages = sortedPageFiles(fs.readdirSync(sessionTempDir), "jpg");
  for (const entry of pages) {
    await autocropJpeg(path.join(sessionTempDir, entry.name));
  }
}

/**
 * Promote per-session temp JPGs to final output (JPG copy or composed PDF),
 * optionally upload to Paperless, then remove the temp dir.
 *
 * Caller is responsible for closing any open sockets BEFORE calling this —
 * see `scanner.ts:973-981` for the rationale (TLS close_notify must hit
 * the wire before the synchronous disk write or the printer RSTs).
 */
export async function finalizeSession(args: FinalizeSessionArgs): Promise<void> {
  const { sessionTempDir, outputDir, sessionTs, action, backPageIndices, paperless } = args;
  try {
    if (args.cropFlatbed) {
      await autocropPages(sessionTempDir);
    }
    let savedPaths: string[];
    if (action === "jpg") {
      savedPaths = promoteTempPagesToOutput(sessionTempDir, outputDir, sessionTs, "jpg");
      log.info(`Scan complete — wrote ${savedPaths.length} JPG file(s); first: ${savedPaths[0]}`);
    } else {
      try {
        const pdfBuf = await composePdfFromJpegs(sessionTempDir, { backPages: backPageIndices });
        const pdfName = generateFilename(sessionTs, "pdf");
        const pdfPath = writeOutputFile(outputDir, pdfName, pdfBuf);
        log.info(`Scan complete — saved PDF to ${pdfPath}`);
        savedPaths = [pdfPath];
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.error(`PDF composition failed: ${msg}. Falling back to JPG output.`);
        savedPaths = promoteTempPagesToOutput(sessionTempDir, outputDir, sessionTs, "jpg");
        log.info(`Saved ${savedPaths.length} JPG file(s) as fallback`);
      }
    }
    if (paperless) {
      // Defense-in-depth: `uploadAllToPaperless` is engineered to never
      // reject (per-file errors are .catch-wrapped inside the module), but
      // a future refactor or a bug above the per-file catch would otherwise
      // turn a completed local scan into a failed scan from one-shot's
      // perspective (it maps any rejection here to exit code 1). Wrap the
      // boundary so the local file is treated as authoritative.
      try {
        await uploadAllToPaperless(savedPaths, paperless);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.error(
          `Paperless upload threw — local scan preserved at ${savedPaths.join(", ")}: ${msg}`,
        );
      }
    }
  } finally {
    fs.rmSync(sessionTempDir, { recursive: true, force: true });
  }
}
