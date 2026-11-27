# Draws app.ico (the same picture as ui/icon.svg) at the sizes Windows asks for.
# Run once after changing the design: pwsh -File desktop/make-icon.ps1
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

function New-Frame([int] $size) {
    $bitmap = [System.Drawing.Bitmap]::new($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $graphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $graphics.Clear([System.Drawing.Color]::Transparent)
    $s = $size / 64.0

    $path = [System.Drawing.Drawing2D.GraphicsPath]::new()
    $x = 2 * $s; $y = 2 * $s; $w = 60 * $s; $h = 60 * $s; $d = 28 * $s
    $path.AddArc($x, $y, $d, $d, 180, 90)
    $path.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
    $path.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
    $path.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
    $path.CloseFigure()
    $brush = [System.Drawing.Drawing2D.LinearGradientBrush]::new(
        [System.Drawing.PointF]::new(0, 0), [System.Drawing.PointF]::new($size, $size),
        [System.Drawing.Color]::FromArgb(0x63, 0x66, 0xF1), [System.Drawing.Color]::FromArgb(0x0E, 0xA5, 0xE9))
    $graphics.FillPath($brush, $path)

    $width = [Math]::Max(5 * $s, 1.7)
    $pen = [System.Drawing.Pen]::new([System.Drawing.Color]::White, [single] $width)
    $pen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $pen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
    $pen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
    function P([double] $px, [double] $py) { [System.Drawing.PointF]::new([single] ($px * $s), [single] ($py * $s)) }
    $graphics.DrawLine($pen, (P 15 24), (P 45 24))
    $graphics.DrawLines($pen, [System.Drawing.PointF[]] @((P 36 15), (P 45 24), (P 36 33)))
    $graphics.DrawLine($pen, (P 49 40), (P 19 40))
    $graphics.DrawLines($pen, [System.Drawing.PointF[]] @((P 28 31), (P 19 40), (P 28 49)))

    $pen.Dispose(); $brush.Dispose(); $path.Dispose(); $graphics.Dispose()
    $stream = [System.IO.MemoryStream]::new()
    $bitmap.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png)
    $bitmap.Dispose()
    return , $stream.ToArray()
}

$sizes = 16, 20, 24, 32, 40, 48, 64, 256
$images = foreach ($size in $sizes) { , (New-Frame $size) }

$out = [System.IO.MemoryStream]::new()
$writer = [System.IO.BinaryWriter]::new($out)
$writer.Write([uint16] 0); $writer.Write([uint16] 1); $writer.Write([uint16] $sizes.Count)
$offset = 6 + 16 * $sizes.Count
for ($i = 0; $i -lt $sizes.Count; $i++) {
    $edge = if ($sizes[$i] -ge 256) { 0 } else { $sizes[$i] }
    $writer.Write([byte] $edge); $writer.Write([byte] $edge); $writer.Write([byte] 0); $writer.Write([byte] 0)
    $writer.Write([uint16] 1); $writer.Write([uint16] 32)
    $writer.Write([uint32] $images[$i].Length); $writer.Write([uint32] $offset)
    $offset += $images[$i].Length
}
foreach ($image in $images) { $writer.Write($image) }
$writer.Flush()
$target = Join-Path $PSScriptRoot 'app.ico'
[System.IO.File]::WriteAllBytes($target, $out.ToArray())
Write-Host "Wrote $target ($($out.Length) bytes)"
