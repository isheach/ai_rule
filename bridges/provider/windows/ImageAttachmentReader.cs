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

    private sealed class BoundedImage
    {
        public byte Kind;
        public int Width, Height;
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

    private static BoundedImage OpenImage(string root, string relative, int available)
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
            using (var handle = Pin(Path.Combine(prefix, parts[parts.Length - 1]), false, out status))
            {
                Require(status.Links == 1 && status.SizeHigh == 0 && status.SizeLow > 0 && status.SizeLow <= Math.Min(MaxFile, available));
                byte[] input = new byte[status.SizeLow];
                using (var stream = new FileStream(handle, FileAccess.Read))
                {
                    for (int offset = 0; offset < input.Length; )
                    {
                        int count = stream.Read(input, offset, input.Length - offset); Require(count > 0);
                        offset += count;
                    }
                    Require(stream.ReadByte() == -1);
                }
                return Normalize(input, extension == ".png", available);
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

    private static BoundedImage Normalize(byte[] input, bool png, int available)
    {
        int width, height;
        if (png) PngSize(input, out width, out height); else JpegSize(input, out width, out height);
        Require(width > 0 && height > 0 && width <= MaxSide && height <= MaxSide && width * height <= 10000000);
        using (var stream = new MemoryStream(input, false))
        using (var decoded = Image.FromStream(stream, false, true))
        {
            Require(decoded.Width == width && decoded.Height == height && decoded.RawFormat.Guid == (png ? ImageFormat.Png.Guid : ImageFormat.Jpeg.Guid));
            using (var clean = new Bitmap(width, height, png ? PixelFormat.Format32bppArgb : PixelFormat.Format24bppRgb))
            using (var output = new MemoryStream())
            {
                using (var drawing = Graphics.FromImage(clean)) drawing.DrawImageUnscaled(decoded, 0, 0);
                clean.Save(output, png ? ImageFormat.Png : ImageFormat.Jpeg);
                Require(output.Length > 0 && output.Length <= Math.Min(MaxFile, available));
                return new BoundedImage { Kind = png ? (byte)1 : (byte)2, Width = width, Height = height, Bytes = output.ToArray() };
            }
        }
    }

    public static int Main()
    {
        try
        {
            var input = new BinaryReader(Console.OpenStandardInput(), Utf8);
            string root = ReadString(input, 4096);
            Require(Regex.IsMatch(root, @"^[A-Za-z]:\\") && !root.StartsWith(@"\\") && Path.GetFullPath(root) == root);
            int count = input.ReadInt32(); Require(count >= 1 && count <= 4);
            string[] paths = new string[count];
            for (int i = 0; i < count; i++) paths[i] = ReadString(input, 960);
            Require(input.BaseStream.ReadByte() == -1);
            var images = new List<BoundedImage>();
            int total = 0;
            foreach (string relative in paths)
            {
                BoundedImage item = OpenImage(root, relative, MaxBatch - total);
                total += item.Bytes.Length;
                images.Add(item);
            }
            using (var result = new BinaryWriter(Console.OpenStandardOutput(), Utf8))
            {
                result.Write(0x49485344); // DSHI in little-endian order
                result.Write(images.Count);
                foreach (BoundedImage item in images)
                {
                    result.Write(item.Kind); result.Write(item.Width); result.Write(item.Height);
                    result.Write(item.Bytes.Length); result.Write(item.Bytes);
                }
            }
            return 0;
        }
        catch { return 2; }
    }
}
