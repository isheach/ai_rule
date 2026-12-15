using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

internal static class ImageAttachmentReader
{
    private const int MaxFile = 5 * 1024 * 1024;
    private const int MaxBatch = 12 * 1024 * 1024;
    private const int MaxSource = 20 * 1024 * 1024;
    private sealed class SizeLimit : Exception { }
    private const int MaxSide = 4096;
    private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
    private static readonly Regex Device = new Regex(@"^(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³]|CONIN\$|CONOUT\$)(?:\.|$)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    private static readonly uint[] CrcTable = CreateCrcTable();

    [StructLayout(LayoutKind.Sequential)]
    private struct FileInfo
    {
        public uint Attributes, CreatedLow, CreatedHigh, AccessedLow, AccessedHigh, WrittenLow, WrittenHigh;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInfo info);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern uint GetFinalPathNameByHandle(SafeFileHandle handle, StringBuilder path, uint size, uint flags);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint GetFileType(SafeFileHandle handle);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern IntPtr FindFirstFileNameW(string name, uint flags, ref uint length, StringBuilder result);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern bool FindNextFileNameW(IntPtr find, ref uint length, StringBuilder result);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool FindClose(IntPtr find);

    private sealed class BoundedImage
    {
        public byte Kind;
        public int Width, Height;
        public bool Resized;
        public byte[] Bytes;
    }

    private static void Require(bool condition) { if (!condition) throw new InvalidDataException(); }
    private static string ReadString(BinaryReader input, int limit)
    {
        int length = input.ReadInt32(); Require(length > 0 && length <= limit);
        byte[] bytes = input.ReadBytes(length); Require(bytes.Length == length);
        return Utf8.GetString(bytes);
    }

    private static bool ValidPart(string part)
    {
        return part.Length > 0 && part != "." && part != ".." && !part.EndsWith(" ") && !part.EndsWith(".") &&
            !Device.IsMatch(part) && !Regex.IsMatch(part, @"[\u0000-\u001f:<>""|?*]");
    }

    private static SafeFileHandle Pin(string expected, bool directory, out FileInfo info)
    {
        const uint readAttributes = 0x0080, readData = 0x80000000, shareRead = 1, openExisting = 3;
        const uint noFollow = 0x00200000, allowDirectory = 0x02000000;
        info = default(FileInfo);
        var handle = CreateFile(expected, directory ? readAttributes : readData, shareRead, IntPtr.Zero,
            openExisting, noFollow | (directory ? allowDirectory : 0), IntPtr.Zero);
        try
        {
            Require(!handle.IsInvalid && GetFileType(handle) == 1 && GetFileInformationByHandle(handle, out info));
            Require((info.Attributes & 0x400) == 0 && ((info.Attributes & 0x10) != 0) == directory);
            var name = new StringBuilder(32768);
            uint size = GetFinalPathNameByHandle(handle, name, (uint)name.Capacity, 0);
            Require(size > 0 && size < name.Capacity);
            string actual = name.ToString();
            Require(actual.StartsWith(@"\\?\", StringComparison.Ordinal));
            Require(String.Equals(expected.TrimEnd('\\'), actual.Substring(4).TrimEnd('\\'), StringComparison.OrdinalIgnoreCase));
            return handle;
        }
        catch { handle.Dispose(); throw; }
    }

    // A game asset can have several names in one project. Inspect names only,
    // never open an alternate path. The selected file stays pinned throughout.
    private static void CheckLinks(string filename, string project, uint links)
    {
        if (links == 1) return;
        Require(links > 1 && links <= 1024 && project.Length > 3);
        string prefix = project.Substring(2).TrimEnd('\\') + "\\";
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var name = new StringBuilder(32768);
        uint length = (uint)name.Capacity;
        IntPtr find = FindFirstFileNameW(filename, 0, ref length, name);
        Require(find != new IntPtr(-1));
        try
        {
            for (;;)
            {
                string alias = name.ToString();
                Require(alias.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) && names.Add(alias) && names.Count <= links);
                foreach (string part in alias.Substring(prefix.Length).Split('\\'))
                    Require(ValidPart(part) && !Regex.IsMatch(part, @"^\.(git|codex|gemini|ssh|aws|azure)$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant));
                name.Length = 0;
                length = (uint)name.Capacity;
                if (!FindNextFileNameW(find, ref length, name))
                {
                    Require(Marshal.GetLastWin32Error() == 38); // ERROR_HANDLE_EOF
                    break;
                }
            }
            Require(names.Count == links && names.Contains(filename.Substring(2)));
        }
        finally { FindClose(find); }
    }

    private static BoundedImage OpenImage(string root, string project, string relative, bool? asPng)
    {
        string[] parts = relative.Replace('/', '\\').Split('\\');
        Require(parts.Length > 0 && parts.Length <= 24 && Array.TrueForAll(parts, ValidPart));
        string extension = Path.GetExtension(parts[parts.Length - 1]).ToLowerInvariant();
        Require(extension == ".png" || extension == ".jpg" || extension == ".jpeg");
        var holds = new List<SafeFileHandle>();
        try
        {
            FileInfo unused;
            // Keep the entire drive-relative ancestry pinned until the byte read is complete.
            string prefix = root.Substring(0, 3);
            holds.Add(Pin(prefix, true, out unused));
            foreach (string part in root.Substring(3).Split(new[] { '\\' }, StringSplitOptions.RemoveEmptyEntries))
            {
                Require(ValidPart(part));
                prefix = Path.Combine(prefix, part);
                holds.Add(Pin(prefix, true, out unused));
            }
            for (int i = 0; i < parts.Length - 1; i++)
            {
                prefix = Path.Combine(prefix, parts[i]);
                holds.Add(Pin(prefix, true, out unused));
            }
            FileInfo status;
            string filename = Path.Combine(prefix, parts[parts.Length - 1]);
            using (var handle = Pin(filename, false, out status))
            {
                Require(status.SizeLow > 0 || status.SizeHigh != 0);
                if (status.SizeHigh != 0 || status.SizeLow > MaxSource) throw new SizeLimit();
                CheckLinks(filename, project, status.Links);
                byte[] input = new byte[status.SizeLow];
                using (var stream = new FileStream(handle, FileAccess.Read))
                {
                    for (int offset = 0; offset < input.Length; )
                    {
                        int count = stream.Read(input, offset, input.Length - offset); Require(count > 0);
                        offset += count;
                    }
                    Require(stream.ReadByte() == -1);
                    FileInfo final;
                    Require(GetFileInformationByHandle(handle, out final) && final.Links == status.Links);
                }
                return Normalize(input, extension == ".png", asPng.HasValue ? MaxSource : MaxFile, asPng);
            }
        }
        finally { for (int i = holds.Count - 1; i >= 0; i--) holds[i].Dispose(); }
    }

    private static uint[] CreateCrcTable()
    {
        var result = new uint[256];
        for (uint i = 0; i < result.Length; i++)
        {
            uint crc = i;
            for (int j = 0; j < 8; j++) crc = (crc & 1) == 0 ? crc >> 1 : (crc >> 1) ^ 0xedb88320;
            result[i] = crc;
        }
        return result;
    }

    private static uint Big32(byte[] bytes, int offset)
    {
        return ((uint)bytes[offset] << 24) | ((uint)bytes[offset + 1] << 16) | ((uint)bytes[offset + 2] << 8) | bytes[offset + 3];
    }

    private static void PngSize(byte[] bytes, out int width, out int height)
    {
        Require(bytes.Length >= 45 && Big32(bytes, 0) == 0x89504e47 && Big32(bytes, 4) == 0x0d0a1a0a);
        Require(Big32(bytes, 8) == 13 && Big32(bytes, 12) == 0x49484452);
        width = checked((int)Big32(bytes, 16)); height = checked((int)Big32(bytes, 20));
        bool sawPixels = false;
        for (int start = 8; start + 12 <= bytes.Length; )
        {
            uint length = Big32(bytes, start), kind = Big32(bytes, start + 4);
            Require(length <= bytes.Length - start - 12 && kind != 0x6163544c && kind != 0x6663544c && kind != 0x66644154);
            Require(start == 8 || kind != 0x49484452);
            int finish = start + 8 + (int)length;
            uint crc = 0xffffffff;
            for (int i = start + 4; i < finish; i++) crc = (crc >> 8) ^ CrcTable[(crc ^ bytes[i]) & 255];
            Require((crc ^ 0xffffffff) == Big32(bytes, finish));
            if (kind == 0x49444154) sawPixels = true;
            if (kind == 0x49454e44) { Require(sawPixels && length == 0 && finish + 4 == bytes.Length); return; }
            start = finish + 4;
        }
        throw new InvalidDataException();
    }

    private static void JpegSize(byte[] bytes, out int width, out int height)
    {
        Require(bytes.Length > 12 && bytes[0] == 255 && bytes[1] == 216 && bytes[bytes.Length - 2] == 255 && bytes[bytes.Length - 1] == 217);
        width = height = 0;
        for (int offset = 2; offset + 4 <= bytes.Length; )
        {
            Require(bytes[offset++] == 255);
            while (offset < bytes.Length && bytes[offset] == 255) offset++;
            Require(offset + 2 < bytes.Length);
            byte marker = bytes[offset++];
            int length = (bytes[offset] << 8) | bytes[offset + 1];
            Require(length >= 2 && length <= bytes.Length - offset);
            if (marker == 0xc0 || marker == 0xc1 || marker == 0xc2)
            {
                Require(width == 0 && length >= 8);
                height = (bytes[offset + 3] << 8) | bytes[offset + 4];
                width = (bytes[offset + 5] << 8) | bytes[offset + 6];
            }
            if (marker == 0xda) { Require(width > 0 && height > 0); return; }
            offset += length;
        }
        throw new InvalidDataException();
    }

    private static BoundedImage Normalize(byte[] input, bool png, int available, bool? asPng = null)
    {
        int width, height;
        if (png) PngSize(input, out width, out height); else JpegSize(input, out width, out height);
        Require(width > 0 && height > 0);
        if (width > MaxSide || height > MaxSide || width * height > 10000000) throw new SizeLimit();
        using (var stream = new MemoryStream(input, false))
        using (var decoded = Image.FromStream(stream, false, true))
        {
            Require(decoded.Width == width && decoded.Height == height && decoded.RawFormat.Guid == (png ? ImageFormat.Png.Guid : ImageFormat.Jpeg.Guid));
            // Opaque RGB screenshots should not gain a 4th channel. Preserve
            // indexed transparency and alpha when the source may have either.
            bool alpha = png && (Image.IsAlphaPixelFormat(decoded.PixelFormat) ||
                (decoded.PixelFormat & PixelFormat.Indexed) != 0 || (decoded.Flags & (int)ImageFlags.HasAlpha) != 0);
            int w = width, h = height;
            for (int pass = 0; pass < 6; pass++)
            {
                using (var clean = new Bitmap(w, h, alpha ? PixelFormat.Format32bppArgb : PixelFormat.Format24bppRgb))
                using (var output = new MemoryStream())
                {
                    using (var drawing = Graphics.FromImage(clean))
                    {
                        drawing.CompositingMode = System.Drawing.Drawing2D.CompositingMode.SourceCopy;
                        // DrawImageUnscaled still observes the source DPI on GDI+.
                        // A 300 DPI JPEG on a 96 DPI bitmap leaves most pixels black.
                        if (w == width && h == height)
                            drawing.DrawImage(decoded, new Rectangle(0, 0, w, h), 0, 0, width, height, GraphicsUnit.Pixel);
                        else
                        {
                            drawing.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
                            drawing.PixelOffsetMode = System.Drawing.Drawing2D.PixelOffsetMode.HighQuality;
                            using (var settings = new ImageAttributes())
                            {
                                settings.SetWrapMode(System.Drawing.Drawing2D.WrapMode.TileFlipXY);
                                drawing.DrawImage(decoded, new Rectangle(0, 0, w, h), 0, 0, width, height, GraphicsUnit.Pixel, settings);
                            }
                        }
                    }
                    clean.Save(output, (asPng ?? png) ? ImageFormat.Png : ImageFormat.Jpeg);
                    Require(output.Length > 0);
                    if (output.Length <= available)
                        return new BoundedImage { Kind = (asPng ?? png) ? (byte)1 : (byte)2, Width = w, Height = h,
                            Resized = w != width || h != height, Bytes = output.ToArray() };
                    double scale = Math.Min(0.94, Math.Sqrt((double)available / output.Length) * 0.96);
                    w = Math.Max(1, (int)(w * scale)); h = Math.Max(1, (int)(h * scale));
                }
            }
            throw new SizeLimit();
        }
    }

    // Hold each ancestor without FILE_SHARE_DELETE while publishing the
    // sanitized bytes. A competing creator wins; never replace its file.
    private static void Publish(string root, BinaryReader input)
    {
        string[] parts = ReadString(input, 960).Replace('/', '\\').Split('\\');
        Require(parts.Length <= 24 && Array.TrueForAll(parts, ValidPart));
        string leaf = parts[parts.Length - 1];
        Require(Regex.IsMatch(leaf, @"\.(png|jpe?g)$", RegexOptions.IgnoreCase));
        int size = input.ReadInt32();
        Require(size > 8 && size <= MaxSource);
        var bytes = input.ReadBytes(size);
        Require(bytes.Length == size && input.BaseStream.ReadByte() == -1);
        int w, h;
        if (leaf.EndsWith(".png", StringComparison.OrdinalIgnoreCase)) PngSize(bytes, out w, out h);
        else JpegSize(bytes, out w, out h);
        Require(w > 0 && h > 0 && w <= MaxSide && h <= MaxSide && w * h <= 10000000);
        var held = new List<SafeFileHandle>();
        try {
            FileInfo unused;
            string parent = root.Substring(0, 3);
            held.Add(Pin(parent, true, out unused));
            foreach (var part in root.Substring(3).Split(new[]{'\\'}, StringSplitOptions.RemoveEmptyEntries)) {
                Require(ValidPart(part));
                parent = Path.Combine(parent, part);
                held.Add(Pin(parent, true, out unused));
            }
            for (int i=0; i<parts.Length-1; i++) {
                parent = Path.Combine(parent, parts[i]);
                held.Add(Pin(parent, true, out unused));
            }
            var tmp = Path.Combine(parent, ".dsh-" + Guid.NewGuid().ToString("N") + ".tmp");
            bool owned = false;
            try {
                using (var file = new FileStream(tmp, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
                    owned = true;
                    file.Write(bytes, 0, bytes.Length);
                    file.Flush(true);
                }
                File.Move(tmp, Path.Combine(parent, leaf));
                owned = false;
            } finally { if (owned) File.Delete(tmp); }
        } finally { foreach (var handle in held) handle.Dispose(); }
    }

    public static int Main(string[] args)
    {
        try
        {
            var input = new BinaryReader(Console.OpenStandardInput(), Utf8);
            string root = ReadString(input, 4096);
            Require(Regex.IsMatch(root, @"^[A-Za-z]:\\") && !root.StartsWith(@"\\") && Path.GetFullPath(root) == root);
            if (args.Length == 1 && args[0] == "--publish") { Publish(root, input); return 0; }
            bool? asPng = null;
            if (args.Length > 0) {
                Require(args.Length == 1 && (args[0] == "--render-png" || args[0] == "--render-jpeg"));
                asPng = args[0] == "--render-png";
            }
            int count = input.ReadInt32(); Require(count >= 1 && count <= (asPng.HasValue ? 1 : 4));
            string[] paths = new string[count];
            for (int i = 0; i < count; i++) paths[i] = ReadString(input, 960);
            string project = root;
            int low = input.BaseStream.ReadByte();
            if (low >= 0)
            {
                int size = low | (input.ReadByte() << 8) | (input.ReadUInt16() << 16);
                Require(size > 0 && size <= 4096);
                byte[] bytes = input.ReadBytes(size);
                Require(bytes.Length == size && input.BaseStream.ReadByte() == -1);
                project = Utf8.GetString(bytes);
                Require(project.Length > 3 && Path.GetFullPath(project) == project &&
                    root.StartsWith(project.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase));
            }
            var images = new List<BoundedImage>();
            foreach (string relative in paths)
                images.Add(OpenImage(root, project, relative, asPng));
            // Allocate from the actual sanitized lengths, independent of order.
            // Small files release their surplus to the remaining larger images.
            var ordered = new List<int>();
            for (int i = 0; i < images.Count; i++) ordered.Add(i);
            ordered.Sort((a, b) => images[a].Bytes.Length.CompareTo(images[b].Bytes.Length));
            int remaining = asPng.HasValue ? MaxSource : MaxBatch, left = images.Count;
            foreach (int index in ordered)
            {
                var item = images[index];
                int budget = remaining / left--;
                if (item.Bytes.Length > budget)
                    images[index] = Normalize(item.Bytes, item.Kind == 1, budget);
                remaining -= images[index].Bytes.Length;
            }
            using (var result = new BinaryWriter(Console.OpenStandardOutput(), Utf8))
            {
                result.Write(0x49485344); // DSHI in little-endian order
                result.Write(images.Count);
                foreach (BoundedImage item in images)
                {
                    result.Write((byte)(item.Kind | (item.Resized ? 128 : 0))); result.Write(item.Width); result.Write(item.Height);
                    result.Write(item.Bytes.Length); result.Write(item.Bytes);
                }
            }
            return 0;
        }
        catch (SizeLimit) { return 3; }
        catch { return 2; }
    }
}
