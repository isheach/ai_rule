using Microsoft.Win32;
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text.RegularExpressions;

namespace AiRule.Sol.Windows
{
    internal sealed class BrokerState
    {
        private const long AuditLimit = 256 * 1024;
        private static readonly byte[] Entropy = Protocol.Utf8.GetBytes("ai_rule.sol_broker.credential.v1");
        private static readonly Regex OpenCodeAccountRef = new Regex(@"\Aocg_[A-Za-z0-9_-]{8,80}\z", RegexOptions.CultureInvariant);
        private const int MaxOpenCodeGoVersions = 1000;
        private readonly string directory;
        private readonly object gate = new object();

        internal BrokerState(string directory) { this.directory = directory; }

        internal static void ProbeProfile()
        {
            // SCM loads the virtual account's profile. A real loaded hive and a user-scope
            // round trip are prerequisites for accepting enrollment or billable requests.
            using (var hive = Registry.Users.OpenSubKey(WindowsPipe.ServiceSid.Value))
                if (hive == null) throw new InvalidOperationException();
            var challenge = new byte[32];
            using (var random = RandomNumberGenerator.Create()) random.GetBytes(challenge);
            byte[] recovered = Unprotect(Protect(challenge));
            if (!challenge.SequenceEqual(recovered)) throw new CryptographicException();
        }

        internal static byte[] Protect(byte[] value)
        {
            return ProtectedData.Protect(value, Entropy, DataProtectionScope.CurrentUser);
        }

        internal static byte[] Unprotect(byte[] value)
        {
            return ProtectedData.Unprotect(value, Entropy, DataProtectionScope.CurrentUser);
        }

        internal byte[] Key()
        {
            lock (gate)
            {
                byte[] protectedKey = ReadOptional("credential.dpapi", 4096);
                if (protectedKey == null) return null;
                byte[] key = Unprotect(protectedKey);
                if (Protocol.ValidKey(key)) return key;
                Array.Clear(key, 0, key.Length);
                throw new CryptographicException();
            }
        }

        internal void SetKey(byte[] key)
        {
            if (!Protocol.ValidKey(key)) throw new InvalidDataException();
            lock (gate) AtomicWrite("credential.dpapi", Protect(key));
        }

        internal static bool ValidOpenCodeAccountRef(string value)
        {
            return value != null && OpenCodeAccountRef.IsMatch(value);
        }

        internal byte[] OpenCodeGoKey(string accountRef, int version)
        {
            ValidateOpenCodeVersion(accountRef, version);
            lock (gate)
            {
                string filename = OpenCodeGoFilename(accountRef, version);
                if (!File.Exists(filename)) return null;
                byte[] protectedKey = ReadKnown(filename, Protocol.MaxKeyBytes + 2048);
                byte[] key = null;
                try
                {
                    key = ProtectedData.Unprotect(protectedKey, OpenCodeEntropy(accountRef, version), DataProtectionScope.CurrentUser);
                    if (!Protocol.ValidOpenCodeGoKey(key)) throw new CryptographicException();
                    return key;
                }
                catch
                {
                    if (key != null) Array.Clear(key, 0, key.Length);
                    throw;
                }
                finally { Array.Clear(protectedKey, 0, protectedKey.Length); }
            }
        }

        internal bool HasOpenCodeGoCredential(string accountRef, int version)
        {
            byte[] key = OpenCodeGoKey(accountRef, version);
            if (key == null) return false;
            Array.Clear(key, 0, key.Length);
            return true;
        }

        internal int ExistingOpenCodeGoProvision(string accountRef, int expectedVersion, byte[] key)
        {
            ValidateOpenCodeProvision(accountRef, expectedVersion, key);
            int version = expectedVersion + 1;
            lock (gate)
            {
                string target = OpenCodeGoFilename(accountRef, version);
                if (File.Exists(target))
                {
                    byte[] stored = OpenCodeGoKey(accountRef, version);
                    if (stored == null) throw new InvalidDataException();
                    try
                    {
                        if (ConstantTimeEquals(stored, key)) return version;
                        throw new BrokerException("OPENCODE_GO_VERSION_CONFLICT");
                    }
                    finally { Array.Clear(stored, 0, stored.Length); }
                }
                if (LatestOpenCodeGoVersion(accountRef) != expectedVersion)
                    throw new BrokerException("OPENCODE_GO_VERSION_CONFLICT");
                return 0;
            }
        }

        internal int ProvisionOpenCodeGoKey(string accountRef, int expectedVersion, byte[] key)
        {
            ValidateOpenCodeProvision(accountRef, expectedVersion, key);
            int version = expectedVersion + 1;
            lock (gate)
            {
                string target = OpenCodeGoFilename(accountRef, version);
                if (File.Exists(target))
                {
                    byte[] stored = OpenCodeGoKey(accountRef, version);
                    if (stored == null) throw new InvalidDataException();
                    try
                    {
                        if (ConstantTimeEquals(stored, key)) return version;
                        throw new BrokerException("OPENCODE_GO_VERSION_CONFLICT");
                    }
                    finally { Array.Clear(stored, 0, stored.Length); }
                }
                if (LatestOpenCodeGoVersion(accountRef) != expectedVersion)
                    throw new BrokerException("OPENCODE_GO_VERSION_CONFLICT");
                byte[] protectedKey = ProtectedData.Protect(key, OpenCodeEntropy(accountRef, version), DataProtectionScope.CurrentUser);
                try { AtomicCreate(OpenCodeGoFilename(accountRef, version), protectedKey); }
                finally { Array.Clear(protectedKey, 0, protectedKey.Length); }
                return version;
            }
        }

        private static void ValidateOpenCodeProvision(string accountRef, int expectedVersion, byte[] key)
        {
            if (!ValidOpenCodeAccountRef(accountRef) || expectedVersion < 0 || expectedVersion >= MaxOpenCodeGoVersions ||
                !Protocol.ValidOpenCodeGoKey(key)) throw new InvalidDataException();
        }

        private static void ValidateOpenCodeVersion(string accountRef, int version)
        {
            if (!ValidOpenCodeAccountRef(accountRef) || version < 1 || version > MaxOpenCodeGoVersions)
                throw new InvalidDataException();
        }

        private string OpenCodeGoFilename(string accountRef, int version)
        {
            ValidateOpenCodeVersion(accountRef, version);
            return Path.Combine(directory, "opencode-go-" + accountRef + "-v" + version.ToString(CultureInfo.InvariantCulture) + ".dpapi");
        }

        private static byte[] OpenCodeEntropy(string accountRef, int version)
        {
            return Protocol.Utf8.GetBytes("ai_rule.opencode_go.credential.v1|" + accountRef + "|" + version.ToString(CultureInfo.InvariantCulture));
        }

        private int LatestOpenCodeGoVersion(string accountRef)
        {
            int latest = 0;
            bool gap = false;
            for (int version = 1; version <= MaxOpenCodeGoVersions; version++)
            {
                if (File.Exists(OpenCodeGoFilename(accountRef, version)))
                {
                    if (gap) throw new InvalidDataException();
                    latest = version;
                }
                else if (latest > 0) gap = true;
            }
            return latest;
        }

        private static bool ConstantTimeEquals(byte[] left, byte[] right)
        {
            if (left == null || right == null || left.Length != right.Length) return false;
            int different = 0;
            for (int i = 0; i < left.Length; i++) different |= left[i] ^ right[i];
            return different == 0;
        }

        internal bool Reserve(DateTime utc, int requestsPerHour)
        {
            if (requestsPerHour < 1 || requestsPerHour > Protocol.MaxCallsPerHour) throw new InvalidDataException();
            lock (gate)
            {
                // Read the full supported bound so a later increase never hides earlier records
                // behind a shorter file. The active limit is applied to the parsed rolling window.
                byte[] previous = ReadOptional("rate.bin", Protocol.MaxCallsPerHour * sizeof(long)) ?? new byte[0];
                if (previous.Length % sizeof(long) != 0) throw new InvalidDataException();
                long last = 0;
                long cutoff = utc.Subtract(TimeSpan.FromHours(1)).Ticks;
                var times = new List<long>();
                for (int offset = 0; offset < previous.Length; offset += sizeof(long))
                {
                    long stamp = BitConverter.ToInt64(previous, offset);
                    if (stamp < last || stamp <= 0 || stamp > DateTime.MaxValue.Ticks) throw new InvalidDataException();
                    if (stamp > cutoff) times.Add(stamp);
                    last = stamp;
                }
                if (times.Count >= requestsPerHour) return false;
                times.Add(Math.Max(last, utc.Ticks));
                AtomicWrite("rate.bin", times.SelectMany(BitConverter.GetBytes).ToArray());
                return true;
            }
        }

        internal void Audit(string operation, string outcome, int status = 0)
        {
            lock (gate)
            {
                string filename = Path.Combine(directory, "audit.jsonl");
                string previous = Path.Combine(directory, "audit.previous.jsonl");
                var info = new FileInfo(filename);
                if (info.Exists && info.Length >= AuditLimit)
                {
                    File.Delete(previous);
                    File.Move(filename, previous);
                }
                var entry = new { time = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture), operation = operation,
                    outcome = outcome, status = status };
                byte[] line = Protocol.Encode(entry);
                using (var stream = new FileStream(filename, FileMode.Append, FileAccess.Write, FileShare.Read))
                {
                    stream.Write(line, 0, line.Length);
                    stream.WriteByte(10);
                    stream.Flush(true);
                }
            }
        }

        internal void TryAudit(string operation, string outcome, int status = 0)
        {
            try { Audit(operation, outcome, status); }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }

        private byte[] ReadOptional(string name, int limit)
        {
            try { return ReadKnown(Path.Combine(directory, name), limit); }
            catch (FileNotFoundException) { return null; }
        }

        internal static byte[] ReadKnown(string filename, int limit)
        {
            if ((File.GetAttributes(filename) & FileAttributes.ReparsePoint) != 0) throw new InvalidDataException();
            using (var stream = new FileStream(filename, FileMode.Open, FileAccess.Read, FileShare.Read))
            {
                return Protocol.ReadBounded(stream, limit, System.Threading.CancellationToken.None).GetAwaiter().GetResult();
            }
        }

        private void AtomicWrite(string name, byte[] bytes)
        {
            string filename = Path.Combine(directory, name);
            string temporary = Path.Combine(directory, name + ".new");
            File.Delete(temporary); // Left by an interrupted update. It contains protected bytes only.
            try
            {
                using (var stream = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                {
                    stream.Write(bytes, 0, bytes.Length);
                    stream.Flush(true);
                }
                if (File.Exists(filename)) File.Replace(temporary, filename, null);
                else File.Move(temporary, filename);
            }
            finally { File.Delete(temporary); }
        }

        private void AtomicCreate(string filename, byte[] bytes)
        {
            string temporary = filename + ".new";
            File.Delete(temporary); // Interrupted scratch bytes remain DPAPI-protected.
            try
            {
                using (var stream = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                {
                    stream.Write(bytes, 0, bytes.Length);
                    stream.Flush(true);
                }
                File.Move(temporary, filename); // Never replace an immutable version.
            }
            finally { if (File.Exists(temporary)) File.Delete(temporary); }
        }
    }
}
