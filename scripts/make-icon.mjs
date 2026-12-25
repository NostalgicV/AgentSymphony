import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = fileURLToPath(new URL('../', import.meta.url));
const assetsDir = join(rootDir, 'assets');
const tauriIconsDir = join(rootDir, 'rust', 'src-tauri', 'icons');
const webDir = join(rootDir, 'src', 'web');
const sourcePng = join(assetsDir, 'agentsymphony-mark-source.png');
mkdirSync(assetsDir, { recursive: true });
mkdirSync(tauriIconsDir, { recursive: true });

function buildIcoFromPngs(entries) {
  const headerSize = 6 + entries.length * 16;
  const totalSize = headerSize + entries.reduce((sum, e) => sum + e.png.length, 0);
  const out = Buffer.alloc(totalSize);
  out.writeUInt16LE(0, 0);
  out.writeUInt16LE(1, 2);
  out.writeUInt16LE(entries.length, 4);

  let offset = headerSize;
  entries.forEach((entry, idx) => {
    const pos = 6 + idx * 16;
    out.writeUInt8(entry.size >= 256 ? 0 : entry.size, pos);
    out.writeUInt8(entry.size >= 256 ? 0 : entry.size, pos + 1);
    out.writeUInt8(0, pos + 2);
    out.writeUInt8(0, pos + 3);
    out.writeUInt16LE(1, pos + 4);
    out.writeUInt16LE(32, pos + 6);
    out.writeUInt32LE(entry.png.length, pos + 8);
    out.writeUInt32LE(offset, pos + 12);
    entry.png.copy(out, offset);
    offset += entry.png.length;
  });
  return out;
}

const workDir = join(tmpdir(), `agentsymphony-icon-${Date.now()}`);
mkdirSync(workDir, { recursive: true });
const sizes = [256, 128, 64, 48, 32, 16];

const psScript = `
Add-Type -AssemblyName System.Drawing
$ErrorActionPreference = 'Stop'

function New-RoundedRectPath([float]$x, [float]$y, [float]$w, [float]$h, [float]$r) {
  $p = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = $r * 2
  $p.AddArc($x, $y, $d, $d, 180, 90)
  $p.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
  $p.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
  $p.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
  $p.CloseFigure()
  return $p
}

$src = [System.Drawing.Bitmap]::FromFile('${sourcePng.replace(/'/g, "''")}')
$S = 512
$bmp = New-Object System.Drawing.Bitmap($S, $S, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
$g.Clear([System.Drawing.Color]::Transparent)

# Pure white squircle with crisp transparent corners
$squircle = New-RoundedRectPath 14 14 484 484 116
$g.SetClip($squircle)
$g.Clear([System.Drawing.Color]::White)

# Aspect-preserving fit inside squircle with balanced optical padding (max 386px wide / 360px tall)
$maxW = 392.0
$maxH = 368.0
$scale = [Math]::Min($maxW / [double]$src.Width, $maxH / [double]$src.Height)
$drawW = [int][Math]::Round($src.Width * $scale)
$drawH = [int][Math]::Round($src.Height * $scale)
$drawX = [int][Math]::Round(($S - $drawW) / 2.0)
$drawY = [int][Math]::Round(($S - $drawH) / 2.0)
$g.DrawImage($src, $drawX, $drawY, $drawW, $drawH)
$g.ResetClip()

# Clean subtle slate rim so white squircle stands out on light & dark taskbars
$rimPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 209, 217, 230), 8.0)
$g.DrawPath($rimPen, $squircle)

foreach ($sz in @(256, 128, 64, 48, 32, 16)) {
  $outBmp = New-Object System.Drawing.Bitmap($sz, $sz, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $og = [System.Drawing.Graphics]::FromImage($outBmp)
  $og.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
  $og.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $og.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $og.DrawImage($bmp, 0, 0, $sz, $sz)
  $outPath = Join-Path '${workDir.replace(/'/g, "''")}' ("icon_" + $sz + ".png")
  $outBmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
  $og.Dispose()
  $outBmp.Dispose()
}
$g.Dispose()
$bmp.Dispose()
$src.Dispose()
`;

const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
  windowsHide: true,
  stdio: 'inherit',
});

const entries = sizes.map(size => ({
  size,
  png: readFileSync(join(workDir, `icon_${size}.png`)),
}));

const png256 = entries.find(e => e.size === 256).png;
const png64 = entries.find(e => e.size === 64).png;
const b64_64 = png64.toString('base64');

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64"><image href="data:image/png;base64,${b64_64}" width="64" height="64"/></svg>`;

writeFileSync(join(assetsDir, 'icon.svg'), svg, 'utf8');
writeFileSync(join(assetsDir, 'icon.png'), png256);
writeFileSync(join(assetsDir, 'icon.ico'), buildIcoFromPngs(entries));

copyFileSync(join(assetsDir, 'icon.png'), join(tauriIconsDir, 'icon.png'));
copyFileSync(join(assetsDir, 'icon.ico'), join(tauriIconsDir, 'icon.ico'));

writeFileSync(
  join(webDir, 'brand-icon.mjs'),
  `// Auto-generated by scripts/make-icon.mjs from assets/agentsymphony-mark-source.png\nexport const BRAND_ICON_DATA_URL = 'data:image/png;base64,${b64_64}';\n`,
  'utf8',
);

console.log('Generated AgentSymphony icons in assets/, rust/src-tauri/icons/, and src/web/brand-icon.mjs');
