import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFile } from "node:child_process";

export interface OptimizedImageResult {
  buffer: Buffer;
  mimeType: string;
  optimized: boolean;
  originalBytes: number;
  durationMs?: number;
  fallbackReason?: string;
}

const DEFAULT_MIN_OPTIMIZE_BYTES = 256 * 1024; // 256 KB
const DEFAULT_MAX_DIMENSION = 1568; // Optimal sweet spot for both Claude & OpenAI vision
const DEFAULT_JPEG_QUALITY = 85;
const MAX_CONCURRENT_IMAGE_JOBS = 2;

let activeImageJobs = 0;
const imageJobWaiters: Array<() => void> = [];

async function withImageConcurrencySlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeImageJobs >= MAX_CONCURRENT_IMAGE_JOBS) {
    await new Promise<void>((resolve) => {
      imageJobWaiters.push(resolve);
    });
  }
  activeImageJobs += 1;
  try {
    return await fn();
  } finally {
    activeImageJobs -= 1;
    const next = imageJobWaiters.shift();
    next?.();
  }
}

/**
 * Downscales & re-encodes large images (e.g. 4K 5MB screenshots -> ~150KB JPEG/PNG)
 * on the local client BEFORE sending over the encrypted tunnel to the Remote Workspace Host.
 *  - Preserves animated GIFs untouched (never flattens to single frame)
 *  - Preserves PNG alpha transparency (keeps PNG format when alpha is present)
 *  - Applies EXIF Orientation (0x0112) rotation so portrait photos stay upright
 *  - Bounded concurrency (max 2 parallel jobs) + 64MP decode pixel cap (Fixes P1-11!)
 */
export async function optimizeImageForWire(
  filePath: string,
  originalBuf: Buffer,
  originalMime: string,
  opts?: {
    minBytesToOptimize?: number;
    maxDimension?: number;
    jpegQuality?: number;
  },
): Promise<OptimizedImageResult> {
  const minBytes = opts?.minBytesToOptimize ?? DEFAULT_MIN_OPTIMIZE_BYTES;
  const maxDim = opts?.maxDimension ?? DEFAULT_MAX_DIMENSION;
  const quality = opts?.jpegQuality ?? DEFAULT_JPEG_QUALITY;
  const t0 = Date.now();

  // Never flatten animated GIFs or unsupported formats; skip already-small images
  if (
    originalBuf.length <= minBytes ||
    process.platform !== "win32" ||
    !/^image\/(png|jpeg|jpg|bmp)$/i.test(originalMime)
  ) {
    return {
      buffer: originalBuf,
      mimeType: originalMime,
      optimized: false,
      originalBytes: originalBuf.length,
    };
  }

  return withImageConcurrencySlot(async () => {
    const baseTmp = path.join(
      os.tmpdir(),
      `t3rw-img-${process.pid}-${crypto.randomBytes(6).toString("hex")}`,
    );
    const outJpg = `${baseTmp}.jpg`;
    const outPng = `${baseTmp}.png`;

    // Pure ASCII PowerShell script passing paths via environment variables (safe for Chinese/spaces/quotes!)
    const psScript = [
      "Add-Type -AssemblyName System.Drawing",
      "$src = $env:T3RW_IMG_SRC",
      "$dstJpg = $env:T3RW_IMG_DST_JPG",
      "$dstPng = $env:T3RW_IMG_DST_PNG",
      "$maxDim = [int]$env:T3RW_IMG_MAX",
      "$qual = [long]$env:T3RW_IMG_QUAL",
      "$img = [System.Drawing.Image]::FromFile($src)",
      "try {",
      "  if (([long]$img.Width * [long]$img.Height) -gt 64000000) { throw 'IMAGE_PIXEL_LIMIT_EXCEEDED' }",
      "  if ($img.PropertyIdList -contains 0x0112) {",
      "    $ori = [BitConverter]::ToUInt16($img.GetPropertyItem(0x0112).Value, 0)",
      "    switch ($ori) {",
      "      2 { $img.RotateFlip([System.Drawing.RotateFlipType]::RotateNoneFlipX) }",
      "      3 { $img.RotateFlip([System.Drawing.RotateFlipType]::Rotate180FlipNone) }",
      "      4 { $img.RotateFlip([System.Drawing.RotateFlipType]::Rotate180FlipX) }",
      "      5 { $img.RotateFlip([System.Drawing.RotateFlipType]::Rotate90FlipX) }",
      "      6 { $img.RotateFlip([System.Drawing.RotateFlipType]::Rotate90FlipNone) }",
      "      7 { $img.RotateFlip([System.Drawing.RotateFlipType]::Rotate270FlipX) }",
      "      8 { $img.RotateFlip([System.Drawing.RotateFlipType]::Rotate270FlipNone) }",
      "    }",
      "  }",
      "  $hasAlpha = [System.Drawing.Image]::IsAlphaPixelFormat($img.PixelFormat)",
      "  $w = $img.Width; $h = $img.Height",
      "  $scale = 1.0",
      "  if ($w -gt $maxDim -or $h -gt $maxDim) { $scale = [Math]::Min($maxDim / [double]$w, $maxDim / [double]$h) }",
      "  $nw = [Math]::Max(1, [int][Math]::Round($w * $scale))",
      "  $nh = [Math]::Max(1, [int][Math]::Round($h * $scale))",
      "  $fmt = if ($hasAlpha) { [System.Drawing.Imaging.PixelFormat]::Format32bppArgb } else { [System.Drawing.Imaging.PixelFormat]::Format24bppRgb }",
      "  $bmp = New-Object System.Drawing.Bitmap($nw, $nh, $fmt)",
      "  try {",
      "    $g = [System.Drawing.Graphics]::FromImage($bmp)",
      "    try {",
      "      if ($hasAlpha) { $g.Clear([System.Drawing.Color]::Transparent) } else { $g.Clear([System.Drawing.Color]::White) }",
      "      $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic",
      "      $g.DrawImage($img, 0, 0, $nw, $nh)",
      "    } finally { $g.Dispose() }",
      "    if ($hasAlpha) {",
      "      $bmp.Save($dstPng, [System.Drawing.Imaging.ImageFormat]::Png)",
      "    } else {",
      "      $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1",
      "      $encParams = New-Object System.Drawing.Imaging.EncoderParameters(1)",
      "      $encParams.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, $qual)",
      "      $bmp.Save($dstJpg, $codec, $encParams)",
      "    }",
      "  } finally { $bmp.Dispose() }",
      "} finally { $img.Dispose() }",
    ].join("\n");

    let fallbackReason: string | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        execFile(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-Command", psScript],
          {
            env: {
              ...process.env,
              T3RW_IMG_SRC: filePath,
              T3RW_IMG_DST_JPG: outJpg,
              T3RW_IMG_DST_PNG: outPng,
              T3RW_IMG_MAX: String(maxDim),
              T3RW_IMG_QUAL: String(quality),
            },
            timeout: 10_000,
            windowsHide: true,
          },
          (err) => (err ? reject(err) : resolve()),
        );
      });

      const chosen = fs.existsSync(outPng)
        ? { path: outPng, mime: "image/png" }
        : fs.existsSync(outJpg)
          ? { path: outJpg, mime: "image/jpeg" }
          : null;
      if (chosen) {
        const compressed = await fs.promises.readFile(chosen.path);
        if (compressed.length > 0 && compressed.length < originalBuf.length) {
          return {
            buffer: compressed,
            mimeType: chosen.mime,
            optimized: true,
            originalBytes: originalBuf.length,
            durationMs: Date.now() - t0,
          };
        }
        fallbackReason = "optimized-not-smaller";
      }
    } catch (err: unknown) {
      fallbackReason = err instanceof Error ? err.message.slice(0, 120) : "optimize-failed";
    } finally {
      await fs.promises.unlink(outJpg).catch(() => {});
      await fs.promises.unlink(outPng).catch(() => {});
    }

    return {
      buffer: originalBuf,
      mimeType: originalMime,
      optimized: false,
      originalBytes: originalBuf.length,
      durationMs: Date.now() - t0,
      ...(fallbackReason ? { fallbackReason } : {}),
    };
  });
}
