using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;

// Draw the same mark for the Windows shell, the tray and the mobile shortcut.
internal static class IconBuild
{
    private static GraphicsPath RoundedRect(float x, float y, float w, float h, float r)
    {
        var path = new GraphicsPath();
        float d = r * 2;
        path.AddArc(x, y, d, d, 180, 90);
        path.AddArc(x + w - d, y, d, d, 270, 90);
        path.AddArc(x + w - d, y + h - d, d, d, 0, 90);
        path.AddArc(x, y + h - d, d, d, 90, 90);
        path.CloseFigure();
        return path;
    }

    private static Bitmap Draw(int size)
    {
        const int scale = 6;
        using (var large = new Bitmap(size * scale, size * scale))
        using (var g = Graphics.FromImage(large))
        using (var forest = new LinearGradientBrush(new Point(0, 0), new Point(256, 256),
            Color.FromArgb(43, 107, 85), Color.FromArgb(12, 65, 54)))
        using (var paper = new SolidBrush(Color.FromArgb(255, 249, 226)))
        using (var gold = new SolidBrush(Color.FromArgb(240, 202, 135)))
        using (var tile = RoundedRect(2, 2, 252, 252, 57))
        using (var nib = new GraphicsPath(FillMode.Alternate))
        using (var band = RoundedRect(-34, -79, 68, 26, 7))
        using (var stroke = new GraphicsPath())
        {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            float factor = (float)large.Width / 256;
            g.ScaleTransform(factor, factor);
            g.FillPath(forest, tile);
            stroke.AddBezier(56, 208, 98, 169, 151, 215, 207, 164);
            stroke.AddBezier(207, 164, 163, 231, 109, 182, 56, 208);
            g.FillPath(gold, stroke);

            g.TranslateTransform(125, 115);
            g.RotateTransform(41);
            g.FillPath(gold, band);
            float slot = size <= 24 ? 4.5f : 3f;
            float hole = size <= 24 ? 13 : 10.5f;
            nib.AddLine(-33, -44, 33, -44);
            nib.AddBezier(33, -44, 37, -33, 46, -18, 55, -9);
            nib.AddBezier(55, -9, 34, 19, 16, 53, slot, 85);
            nib.AddLine(slot, 85, slot, 10);
            nib.AddLine(slot, 10, -slot, 10);
            nib.AddLine(-slot, 10, -slot, 85);
            nib.AddBezier(-slot, 85, -16, 53, -34, 19, -55, -9);
            nib.AddBezier(-55, -9, -46, -18, -37, -33, -33, -44);
            nib.CloseFigure();
            using (var cut = new Region(nib))
            using (var breather = new GraphicsPath())
            {
                breather.AddEllipse(-hole, 5-hole, 2*hole, 2*hole);
                cut.Exclude(breather);
                g.FillRegion(paper, cut);
            }
            var result = new Bitmap(size, size);
            using (var target = Graphics.FromImage(result))
            {
                target.CompositingMode = CompositingMode.SourceCopy;
                target.InterpolationMode = InterpolationMode.HighQualityBicubic;
                target.PixelOffsetMode = PixelOffsetMode.HighQuality;
                target.DrawImage(large, new Rectangle(0, 0, size, size));
            }
            return result;
        }
    }

    private static byte[] Encode(Bitmap bitmap)
    {
        int size = bitmap.Width;
        using (var stream = new MemoryStream())
        using (var writer = new BinaryWriter(stream))
        {
            if (size == 256)
                bitmap.Save(stream, ImageFormat.Png);
            else
            {
                // Classic 32-bit DIB and 1-bit mask for older shell icon readers.
                writer.Write(40);
                writer.Write(size);
                writer.Write(size * 2);
                writer.Write((short)1);
                writer.Write((short)32);
                writer.Write(new byte[24]);
                int stride = (size + 31) / 32 * 4;
                var mask = new byte[stride * size];
                for (int row = 0; row < size; row++)
                for (int x = 0; x < size; x++)
                {
                    Color c = bitmap.GetPixel(x, size - row - 1);
                    writer.Write(c.ToArgb());
                    if (c.A == 0)
                        mask[row * stride + (x / 8)] |= (byte)(128 >> (x % 8));
                }
                writer.Write(mask);
            }
            return stream.ToArray();
        }
    }

    private static void Main(string[] args)
    {
        var sizes = new int[] { 16, 20, 24, 32, 40, 48, 64, 96, 128, 256 };
        var frames = new byte[sizes.Length][];
        using (var writer = new BinaryWriter(File.Create(Path.Combine(args[0], "inkdesk.ico"))))
        {
            writer.Write((short)0);
            writer.Write((short)1);
            writer.Write((short)sizes.Length);
            int offset = 6 + 16 * sizes.Length;
            for (int i = 0; i < sizes.Length; i++)
            {
                int size = sizes[i];
                using (var bitmap = Draw(size))
                    frames[i] = Encode(bitmap);
                if (size == 256)
                    File.WriteAllBytes(Path.Combine(args[0], "inkdesk.png"), frames[i]);
                writer.Write((byte)(size % 256));
                writer.Write((byte)(size % 256));
                writer.Write((short)0);
                writer.Write((short)1);
                writer.Write((short)32);
                writer.Write(frames[i].Length);
                writer.Write(offset);
                offset += frames[i].Length;
            }
            foreach (var frame in frames)
                writer.Write(frame);
        }
    }
}
