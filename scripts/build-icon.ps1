Add-Type -AssemblyName System.Drawing

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$assetsDir = Join-Path $projectRoot 'assets'
$publicDir = Join-Path $projectRoot 'public'
if (!(Test-Path $assetsDir)) { New-Item -ItemType Directory -Path $assetsDir | Out-Null }

function New-RoundedRectPath([float]$x, [float]$y, [float]$w, [float]$h, [float]$r) {
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $d = $r * 2
    $path.AddArc($x, $y, $d, $d, 180, 90)
    $path.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
    $path.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
    $path.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
    $path.CloseFigure()
    return $path
}

function Color-Hex([string]$hex, [int]$alpha = 255) {
    $hex = $hex.TrimStart('#')
    $r = [Convert]::ToInt32($hex.Substring(0, 2), 16)
    $g = [Convert]::ToInt32($hex.Substring(2, 2), 16)
    $b = [Convert]::ToInt32($hex.Substring(4, 2), 16)
    return [System.Drawing.Color]::FromArgb($alpha, $r, $g, $b)
}

# Render at 512x512 RGBA for crisp supersampling
$size = 512
$bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g.Clear([System.Drawing.Color]::Transparent)

# 1. Rounded-square app icon base
$cardPath = New-RoundedRectPath 24 24 464 464 106
$bgBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
    (New-Object System.Drawing.PointF(24, 24)),
    (New-Object System.Drawing.PointF(488, 488)),
    (Color-Hex '#1a2744'),
    (Color-Hex '#0a0f1d')
)
$g.FillPath($bgBrush, $cardPath)

# Clip interior elements inside rounded square
$savedState = $g.Save()
$g.SetClip($cardPath)

# Subtle warm ambient glow behind the kitten
$glowPath = New-Object System.Drawing.Drawing2D.GraphicsPath
$glowPath.AddEllipse(86, 110, 340, 340)
$glowBrush = New-Object System.Drawing.Drawing2D.PathGradientBrush($glowPath)
$glowBrush.CenterColor = Color-Hex '#38bdf8' 52
$glowBrush.SurroundColors = @([System.Drawing.Color]::FromArgb(0, 56, 189, 248))
$g.FillPath($glowBrush, $glowPath)

# Subtle chart grid lines
$gridPen = New-Object System.Drawing.Pen((Color-Hex '#334155' 55), 2)
foreach ($gy in @(110, 190, 270, 350, 430)) {
    $g.DrawLine($gridPen, 24, $gy, 488, $gy)
}
foreach ($gx in @(110, 190, 270, 350, 430)) {
    $g.DrawLine($gridPen, $gx, 24, $gx, 488)
}

# Mini K-line candlesticks across top-left & top-right (Taiwan: Red up, Green down)
$candles = @(
    @{ x = 76;  wickTop = 108; wickBot = 212; bodyTop = 132; bodyH = 56; up = $false },
    @{ x = 114; wickTop = 94;  wickBot = 196; bodyTop = 112; bodyH = 62; up = $true  },
    @{ x = 398; wickTop = 86;  wickBot = 186; bodyTop = 104; bodyH = 58; up = $true  },
    @{ x = 436; wickTop = 62;  wickBot = 160; bodyTop = 78;  bodyH = 58; up = $true  }
)
foreach ($c in $candles) {
    $col = if ($c.up) { Color-Hex '#ff4d5a' 220 } else { Color-Hex '#22c55e' 220 }
    $wPen = New-Object System.Drawing.Pen($col, 4)
    $wPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $wPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
    $g.DrawLine($wPen, $c.x, $c.wickTop, $c.x, $c.wickBot)
    $cPath = New-RoundedRectPath ($c.x - 10) $c.bodyTop 20 $c.bodyH 5
    $cBrush = New-Object System.Drawing.SolidBrush($col)
    $g.FillPath($cBrush, $cPath)
}

# Rising golden MA curve sweeping across background
$maPenGlow = New-Object System.Drawing.Pen((Color-Hex '#fbbf24' 70), 14)
$maPenGlow.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
$maPenGlow.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
$maPenGlow.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
$maPen = New-Object System.Drawing.Pen((Color-Hex '#fbbf24' 235), 6)
$maPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
$maPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
$curvePts = @(
    (New-Object System.Drawing.PointF(42, 236)),
    (New-Object System.Drawing.PointF(135, 168)),
    (New-Object System.Drawing.PointF(260, 178)),
    (New-Object System.Drawing.PointF(385, 132)),
    (New-Object System.Drawing.PointF(468, 86))
)
$g.DrawCurve($maPenGlow, $curvePts, 0.45)
$g.DrawCurve($maPen, $curvePts, 0.45)

# 2. Cute Chubby Kitten Body (peeking from bottom)
$bodyBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
    (New-Object System.Drawing.PointF(256, 330)),
    (New-Object System.Drawing.PointF(256, 500)),
    (Color-Hex '#fb923c'),
    (Color-Hex '#ea580c')
)
$g.FillEllipse($bodyBrush, 128, 344, 256, 195)
# Cream belly patch
$bellyBrush = New-Object System.Drawing.SolidBrush((Color-Hex '#fff7ed'))
$g.FillEllipse($bellyBrush, 186, 376, 140, 150)

# 3. Kitten Ears (outer orange + inner pink)
$earBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
    (New-Object System.Drawing.PointF(160, 110)),
    (New-Object System.Drawing.PointF(160, 260)),
    (Color-Hex '#fb923c'),
    (Color-Hex '#ea580c')
)
$innerEarBrush = New-Object System.Drawing.SolidBrush((Color-Hex '#fda4af'))

# Left Ear
$leftEar = New-Object System.Drawing.Drawing2D.GraphicsPath
$leftEar.AddClosedCurve(@(
    (New-Object System.Drawing.PointF(132, 236)),
    (New-Object System.Drawing.PointF(122, 130)),
    (New-Object System.Drawing.PointF(214, 176))
), 0.25)
$g.FillPath($earBrush, $leftEar)

$leftInner = New-Object System.Drawing.Drawing2D.GraphicsPath
$leftInner.AddClosedCurve(@(
    (New-Object System.Drawing.PointF(146, 220)),
    (New-Object System.Drawing.PointF(140, 154)),
    (New-Object System.Drawing.PointF(196, 186))
), 0.25)
$g.FillPath($innerEarBrush, $leftInner)

# Right Ear
$rightEar = New-Object System.Drawing.Drawing2D.GraphicsPath
$rightEar.AddClosedCurve(@(
    (New-Object System.Drawing.PointF(380, 236)),
    (New-Object System.Drawing.PointF(390, 130)),
    (New-Object System.Drawing.PointF(298, 176))
), 0.25)
$g.FillPath($earBrush, $rightEar)

$rightInner = New-Object System.Drawing.Drawing2D.GraphicsPath
$rightInner.AddClosedCurve(@(
    (New-Object System.Drawing.PointF(366, 220)),
    (New-Object System.Drawing.PointF(372, 154)),
    (New-Object System.Drawing.PointF(316, 186))
), 0.25)
$g.FillPath($innerEarBrush, $rightInner)

# Soft drop shadow under head
$shadowBrush = New-Object System.Drawing.SolidBrush((Color-Hex '#7c2d12' 60))
$g.FillEllipse($shadowBrush, 122, 200, 268, 220)

# 4. Kitten Chubby Head
$headRect = New-Object System.Drawing.RectangleF(114, 172, 284, 234)
$headPath = New-Object System.Drawing.Drawing2D.GraphicsPath
$headPath.AddEllipse($headRect)
$headBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
    (New-Object System.Drawing.PointF(256, 170)),
    (New-Object System.Drawing.PointF(256, 408)),
    (Color-Hex '#fdba74'),
    (Color-Hex '#f97316')
)
$g.FillPath($headBrush, $headPath)

# Clip forehead stripes & muzzle inside head
$headClipState = $g.Save()
$g.SetClip($headPath)

# Cute tabby stripes on forehead
$stripeBrush = New-Object System.Drawing.SolidBrush((Color-Hex '#c2410c' 210))
$g.FillPath($stripeBrush, (New-RoundedRectPath 246 164 20 56 10))
$g.FillPath($stripeBrush, (New-RoundedRectPath 214 168 16 42 8))
$g.FillPath($stripeBrush, (New-RoundedRectPath 282 168 16 42 8))

# Side cheek tabby stripes
$g.FillPath($stripeBrush, (New-RoundedRectPath 100 264 46 14 7))
$g.FillPath($stripeBrush, (New-RoundedRectPath 100 290 40 13 6))
$g.FillPath($stripeBrush, (New-RoundedRectPath 366 264 46 14 7))
$g.FillPath($stripeBrush, (New-RoundedRectPath 372 290 40 13 6))

# Soft cream-white lower face / muzzle mask
$muzzleBrush = New-Object System.Drawing.SolidBrush((Color-Hex '#fff7ed'))
$g.FillEllipse($muzzleBrush, 146, 282, 220, 148)
$g.FillEllipse($muzzleBrush, 204, 268, 104, 84)

$g.Restore($headClipState)

# 5. Rosy Blush Cheeks
$blushBrush = New-Object System.Drawing.SolidBrush((Color-Hex '#fb7185' 115))
$g.FillEllipse($blushBrush, 148, 304, 46, 26)
$g.FillEllipse($blushBrush, 318, 304, 46, 26)

# 6. Big Glossy Kawaii Eyes
$eyeDark = New-Object System.Drawing.SolidBrush((Color-Hex '#1c192b'))
$eyeShine = New-Object System.Drawing.SolidBrush((Color-Hex '#ffffff'))
$eyeRim = New-Object System.Drawing.SolidBrush((Color-Hex '#38bdf8' 90))

# Left eye
$g.FillEllipse($eyeDark, 174, 246, 50, 56)
$g.FillEllipse($eyeRim, 198, 282, 16, 14)
$g.FillEllipse($eyeShine, 184, 255, 19, 19)
$g.FillEllipse($eyeShine, 206, 276, 9, 9)

# Right eye
$g.FillEllipse($eyeDark, 288, 246, 50, 56)
$g.FillEllipse($eyeRim, 312, 282, 16, 14)
$g.FillEllipse($eyeShine, 298, 255, 19, 19)
$g.FillEllipse($eyeShine, 320, 276, 9, 9)

# 7. Cute Tiny Pink Nose & 'w' Cat Smile
$nosePath = New-Object System.Drawing.Drawing2D.GraphicsPath
$nosePath.AddClosedCurve(@(
    (New-Object System.Drawing.PointF(244, 304)),
    (New-Object System.Drawing.PointF(268, 304)),
    (New-Object System.Drawing.PointF(256, 318))
), 0.35)
$noseBrush = New-Object System.Drawing.SolidBrush((Color-Hex '#fb7185'))
$g.FillPath($noseBrush, $nosePath)

$mouthPen = New-Object System.Drawing.Pen((Color-Hex '#7c2d12'), 5.5)
$mouthPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
$mouthPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
$g.DrawArc($mouthPen, 224, 312, 32, 28, 10, 160)
$g.DrawArc($mouthPen, 256, 312, 32, 28, 10, 160)

# 8. Delicate Whiskers
$whiskerPen = New-Object System.Drawing.Pen((Color-Hex '#7c2d12' 180), 4.5)
$whiskerPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
$whiskerPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
$g.DrawLine($whiskerPen, 152, 310, 96, 300)
$g.DrawLine($whiskerPen, 150, 326, 94, 330)
$g.DrawLine($whiskerPen, 360, 310, 416, 300)
$g.DrawLine($whiskerPen, 362, 326, 418, 330)

# 9. Adorable Little Paws resting at bottom
$pawOutline = New-Object System.Drawing.Pen((Color-Hex '#ea580c' 140), 4)
$g.FillEllipse($muzzleBrush, 146, 396, 68, 52)
$g.DrawEllipse($pawOutline, 146, 396, 68, 52)
$g.FillEllipse($muzzleBrush, 298, 396, 68, 52)
$g.DrawEllipse($pawOutline, 298, 396, 68, 52)

# Tiny pink paw beans / toe lines
$toePen = New-Object System.Drawing.Pen((Color-Hex '#ea580c' 160), 3.5)
$toePen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
$toePen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
$g.DrawLine($toePen, 170, 424, 170, 442)
$g.DrawLine($toePen, 190, 424, 190, 442)
$g.DrawLine($toePen, 322, 424, 322, 442)
$g.DrawLine($toePen, 342, 424, 342, 442)

# Small glowing red bullish ticker pill between paws
$pillPath = New-RoundedRectPath 224 410 64 28 14
$pillBrush = New-Object System.Drawing.SolidBrush((Color-Hex '#ff4d5a'))
$g.FillPath($pillBrush, $pillPath)
# Upward arrow inside pill
$arrPen = New-Object System.Drawing.Pen((Color-Hex '#ffffff'), 4.5)
$arrPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
$arrPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
$arrPen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
$g.DrawLines($arrPen, @(
    (New-Object System.Drawing.PointF(240, 429)),
    (New-Object System.Drawing.PointF(252, 419)),
    (New-Object System.Drawing.PointF(260, 425)),
    (New-Object System.Drawing.PointF(272, 417))
))

$g.Restore($savedState)

# Crisp outer glass-like border on the rounded square
$borderPen = New-Object System.Drawing.Pen((Color-Hex '#94a3b8' 75), 5)
$g.DrawPath($borderPen, $cardPath)

# Save master 512x512 PNG
$masterPngPath = Join-Path $assetsDir 'cat-observatory.png'
$bmp.Save($masterPngPath, [System.Drawing.Imaging.ImageFormat]::Png)

# Helper to resize cleanly and return PNG bytes (comma prevents PowerShell array unrolling)
function Get-ResizedPngBytes([System.Drawing.Bitmap]$src, [int]$targetSize) {
    $dst = New-Object System.Drawing.Bitmap($targetSize, $targetSize, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $dg = [System.Drawing.Graphics]::FromImage($dst)
    $dg.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
    $dg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $dg.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $dg.Clear([System.Drawing.Color]::Transparent)
    $dg.DrawImage($src, 0, 0, $targetSize, $targetSize)
    $dg.Dispose()
    $ms = New-Object System.IO.MemoryStream
    $dst.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    $dst.Dispose()
    [byte[]]$bytes = $ms.ToArray()
    $ms.Dispose()
    return ,$bytes
}

# Build genuine multi-resolution Windows ICO (PNG-in-ICO, lossless 32-bit RGBA)
$icoSizes = @(256, 128, 64, 48, 32, 16)
$frames = New-Object System.Collections.ArrayList
foreach ($sz in $icoSizes) {
    [byte[]]$pngBytes = Get-ResizedPngBytes $bmp $sz
    [void]$frames.Add([PSCustomObject]@{ Size = $sz; Bytes = $pngBytes })
}

$icoPath = Join-Path $assetsDir 'cat-observatory.ico'
$fs = [System.IO.File]::Open($icoPath, [System.IO.FileMode]::Create)
$bw = New-Object System.IO.BinaryWriter($fs)

# ICONDIR header (6 bytes)
$bw.Write([UInt16]0)             # Reserved
$bw.Write([UInt16]1)             # Type = 1 (ICO)
$bw.Write([UInt16]$frames.Count) # Count

$offset = 6 + (16 * $frames.Count)
foreach ($f in $frames) {
    $sz = [int]$f.Size
    [byte[]]$pngBytes = $f.Bytes
    $wByte = if ($sz -ge 256) { [byte]0 } else { [byte]$sz }
    $bw.Write($wByte)                  # Width
    $bw.Write($wByte)                  # Height
    $bw.Write([byte]0)                 # ColorCount
    $bw.Write([byte]0)                 # Reserved
    $bw.Write([UInt16]1)               # Planes
    $bw.Write([UInt16]32)              # BitCount (32bpp RGBA)
    $bw.Write([UInt32]$pngBytes.Length)# BytesInRes
    $bw.Write([UInt32]$offset)         # ImageOffset
    $offset += $pngBytes.Length
}
foreach ($f in $frames) {
    [byte[]]$pngBytes = $f.Bytes
    $bw.Write($pngBytes)
}
$bw.Close()
$fs.Close()

# Verify ICO loads cleanly in .NET System.Drawing.Icon
$testIcon = New-Object System.Drawing.Icon($icoPath)
Write-Output "Verified ICO dimensions: $($testIcon.Width)x$($testIcon.Height)"
$testIcon.Dispose()

# Also copy ICO and 64px PNG to public/ for browser favicon
Copy-Item -Force $icoPath (Join-Path $publicDir 'favicon.ico')
[byte[]]$favBytes = Get-ResizedPngBytes $bmp 64
[System.IO.File]::WriteAllBytes((Join-Path $publicDir 'favicon.png'), $favBytes)

$g.Dispose()
$bmp.Dispose()

Write-Output "Generated: $masterPngPath"
Write-Output "Generated: $icoPath ($((Get-Item $icoPath).Length) bytes)"
