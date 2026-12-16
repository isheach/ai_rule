using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;

namespace AiRule.Sol.Windows
{
    internal static class OpenCodeGo
    {
        internal const string CredentialProtocol = "opencode-go-credential";
        internal const string UsageProtocol = "opencode-go-usage";
        internal const string ChatProtocol = "openai-chat-completions";
        internal const string Model = "deepseek-v4.1-flash";
        internal const string ContentType = "text/event-stream";
        internal const int MaxUsageBytes = 16 * 1024;
        internal const int MaxChatMessages = 512;
        internal const int MaxTools = 64;
        private static readonly Regex SessionId = new Regex(@"\A[A-Za-z0-9._:-]{1,128}\z", RegexOptions.CultureInvariant);
        private static readonly Regex FunctionName = new Regex(@"\A[A-Za-z0-9_-]{1,128}\z", RegexOptions.CultureInvariant);
        private static readonly HashSet<string> Roles = new HashSet<string>(new[] { "system", "developer", "user", "assistant", "tool" }, StringComparer.Ordinal);
        private static readonly string[] ChatFields = {
            "model", "messages", "stream", "stream_options", "max_tokens", "max_completion_tokens", "temperature",
            "top_p", "stop", "tools", "tool_choice", "parallel_tool_calls", "frequency_penalty", "presence_penalty",
            "seed", "response_format", "reasoning_effort", "user", "n", "logprobs", "top_logprobs", "thinking"
        };

        internal static byte[] CredentialBytes(string value)
        {
            if (value == null || value.Length < 8 || value.Length > Protocol.MaxKeyBytes) throw new InvalidDataException();
            var bytes = new byte[value.Length];
            for (int i = 0; i < value.Length; i++)
            {
                char character = value[i];
                if (character < 33 || character > 126) { Array.Clear(bytes, 0, bytes.Length); throw new InvalidDataException(); }
                bytes[i] = (byte)character;
            }
            if (!Protocol.ValidOpenCodeGoKey(bytes)) { Array.Clear(bytes, 0, bytes.Length); throw new InvalidDataException(); }
            return bytes;
        }

        internal static void ValidateAccountVersion(string accountRef, int version)
        {
            if (!BrokerState.ValidOpenCodeAccountRef(accountRef) || version < 1 || version > 1000)
                throw new InvalidDataException();
        }

        internal static byte[] ValidateChatRequest(object rawBody, byte[] key, string sessionId)
        {
            if (key == null || !Protocol.ValidOpenCodeGoKey(key) || sessionId == null || !SessionId.IsMatch(sessionId))
                throw new InvalidDataException();
            var body = Protocol.Object(rawBody);
            Protocol.Fields(body, new[] { "model", "messages", "stream", "stream_options" }, ChatFields.Skip(4).ToArray());
            if (!Model.Equals(Protocol.Get(body, "model") as string, StringComparison.Ordinal) || !true.Equals(body["stream"]))
                throw new InvalidDataException();
            var streamOptions = Protocol.Object(body["stream_options"]);
            Protocol.Fields(streamOptions, new[] { "include_usage" });
            if (!true.Equals(Protocol.Get(streamOptions, "include_usage"))) throw new InvalidDataException();

            object[] messages = Protocol.Array(body["messages"]);
            if (messages.Length == 0 || messages.Length > MaxChatMessages) throw new InvalidDataException();
            foreach (object rawMessage in messages) ValidateMessage(Protocol.Object(rawMessage));
            if (body.ContainsKey("tools")) ValidateTools(Protocol.Array(body["tools"]));
            if (body.ContainsKey("tool_choice")) ValidateToolChoice(body["tool_choice"]);
            if (body.ContainsKey("parallel_tool_calls") && !(body["parallel_tool_calls"] is bool)) throw new InvalidDataException();
            if (body.ContainsKey("max_tokens")) ValidateTokenCount(body["max_tokens"]);
            if (body.ContainsKey("max_completion_tokens")) ValidateTokenCount(body["max_completion_tokens"]);
            if (body.ContainsKey("temperature")) ValidateNumber(body["temperature"], 0, 2);
            if (body.ContainsKey("top_p")) ValidateNumber(body["top_p"], 0, 1);
            if (body.ContainsKey("frequency_penalty")) ValidateNumber(body["frequency_penalty"], -2, 2);
            if (body.ContainsKey("presence_penalty")) ValidateNumber(body["presence_penalty"], -2, 2);
            if (body.ContainsKey("seed") && !(body["seed"] is int)) throw new InvalidDataException();
            if (body.ContainsKey("n") && (!(body["n"] is int) || (int)body["n"] != 1)) throw new InvalidDataException();
            if (body.ContainsKey("top_logprobs") && (!(body["top_logprobs"] is int) || (int)body["top_logprobs"] < 0 || (int)body["top_logprobs"] > 20))
                throw new InvalidDataException();
            if (body.ContainsKey("logprobs") && !(body["logprobs"] is bool)) throw new InvalidDataException();
            if (body.ContainsKey("stop")) ValidateStop(body["stop"]);
            if (body.ContainsKey("reasoning_effort") && !new[] { "none", "minimal", "low", "medium", "high", "xhigh", "max" }.Contains(body["reasoning_effort"] as string))
                throw new InvalidDataException();
            if (body.ContainsKey("thinking"))
            {
                var thinking = Protocol.Object(body["thinking"]);
                Protocol.Fields(thinking, new[] { "type" });
                if (!"enabled".Equals(Protocol.Get(thinking, "type"))) throw new InvalidDataException();
            }
            if (body.ContainsKey("user") && !ShortString(body["user"], 200)) throw new InvalidDataException();
            if (body.ContainsKey("response_format")) ValidateJsonValue(body["response_format"], 0);

            byte[] normalized;
            try { normalized = Protocol.Encode(body, Protocol.MaxGoInputBytes); }
            catch (InvalidOperationException) { throw new BodyTooLargeException(); }
            if (normalized.Length > Protocol.MaxGoInputBytes) { Array.Clear(normalized, 0, normalized.Length); throw new BodyTooLargeException(); }
            if (ContainsSecret(normalized, key)) { Array.Clear(normalized, 0, normalized.Length); throw new InvalidDataException(); }
            return normalized;
        }

        internal static Dictionary<string, object> ValidateUsage(byte[] data, byte[] key, bool requireValidMeter)
        {
            if (data == null || data.Length == 0 || data.Length > MaxUsageBytes || key == null) throw new InvalidDataException();
            if (ContainsSecret(data, key)) throw new InvalidDataException();
            var source = Protocol.Parse(data, MaxUsageBytes);
            Protocol.Fields(source, new[] { "usage" });
            var usage = Protocol.Object(source["usage"]);
            var result = new Dictionary<string, object>(StringComparer.Ordinal);
            int validMeters = 0;
            foreach (string meterName in new[] { "rolling", "weekly", "monthly" })
            {
                if (!usage.ContainsKey(meterName) || usage[meterName] == null) continue;
                var meter = Protocol.Object(usage[meterName]);
                var projected = new Dictionary<string, object>(StringComparer.Ordinal);
                object rawStatus = Protocol.Get(meter, "status");
                string status = rawStatus as string;
                bool validStatus = status == "ok" || status == "rate-limited";
                if (validStatus) projected.Add("status", status);

                object rawPercent = Protocol.Get(meter, "percent");
                bool validPercent = rawPercent is int && (int)rawPercent >= 0 && (int)rawPercent <= 100;
                if (validPercent) projected.Add("percent", rawPercent);

                object rawReset = Protocol.Get(meter, "resetsAt");
                string reset = rawReset as string;
                if (ValidReset(reset)) projected.Add("resetsAt", reset);

                if (validStatus && validPercent) validMeters++;
                if (projected.Count > 0) result.Add(meterName, projected);
            }
            if (requireValidMeter && validMeters == 0) throw new InvalidDataException();
            return new Dictionary<string, object>(StringComparer.Ordinal) { { "usage", result } };
        }

        internal static bool ContainsSecret(byte[] data, byte[] key)
        {
            if (data == null || key == null || key.Length == 0) return false;
            string text;
            try { text = Protocol.Utf8.GetString(data); }
            catch { return true; }
            return text.IndexOf(Encoding.ASCII.GetString(key), StringComparison.Ordinal) >= 0;
        }

        internal static bool ContainsSecret(object value, byte[] key)
        {
            string secret = Encoding.ASCII.GetString(key);
            if (value is string) return ((string)value).IndexOf(secret, StringComparison.Ordinal) >= 0;
            var map = value as Dictionary<string, object>;
            if (map != null) return map.Values.Any(item => ContainsSecret(item, key));
            var items = value as object[];
            return items != null && items.Any(item => ContainsSecret(item, key));
        }

        private static bool ValidReset(string value)
        {
            DateTimeOffset parsed;
            return value != null && value.Length <= 40 && value.EndsWith("Z", StringComparison.Ordinal) &&
                DateTimeOffset.TryParse(value, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out parsed);
        }

        private static void ValidateMessage(Dictionary<string, object> message)
        {
            Protocol.Fields(message, new[] { "role" }, "content", "name", "tool_call_id", "tool_calls", "refusal", "reasoning_content");
            string role = message["role"] as string;
            if (!Roles.Contains(role)) throw new InvalidDataException();
            if (message.ContainsKey("content") && message["content"] != null) ValidateContent(message["content"], role == "user");
            else if (message.ContainsKey("content") && role != "assistant") throw new InvalidDataException();
            else if (role != "assistant") throw new InvalidDataException();
            if (message.ContainsKey("name") && !ValidFunctionName(message["name"] as string)) throw new InvalidDataException();
            if (message.ContainsKey("tool_call_id") && !ShortString(message["tool_call_id"], 256)) throw new InvalidDataException();
            if (message.ContainsKey("refusal") && !ShortString(message["refusal"], Protocol.MaxGoInputBytes)) throw new InvalidDataException();
            if (message.ContainsKey("reasoning_content") && !ShortString(message["reasoning_content"], Protocol.MaxGoInputBytes)) throw new InvalidDataException();
            if (message.ContainsKey("tool_calls"))
            {
                object[] calls = Protocol.Array(message["tool_calls"]);
                if (calls.Length == 0 || calls.Length > MaxTools) throw new InvalidDataException();
                foreach (object rawCall in calls)
                {
                    var call = Protocol.Object(rawCall);
                    Protocol.Fields(call, new[] { "type", "function" }, "id", "index");
                    if (!"function".Equals(call["type"])) throw new InvalidDataException();
                    if (call.ContainsKey("id") && !ShortString(call["id"], 256)) throw new InvalidDataException();
                    if (call.ContainsKey("index") && !(call["index"] is int)) throw new InvalidDataException();
                    var function = Protocol.Object(call["function"]);
                    Protocol.Fields(function, new[] { "name", "arguments" });
                    if (!ValidFunctionName(function["name"] as string) || !ShortString(function["arguments"], 256 * 1024))
                        throw new InvalidDataException();
                }
            }
        }

        // This adapter forwards inline pixels only. Never let an image block cause
        // a network fetch, local path lookup or model/credential override.
        private static void ValidateInlineImage(Dictionary<string, object> part)
        {
            Protocol.Fields(part, new[] { "type", "image_url" });
            var image = Protocol.Object(part["image_url"]);
            Protocol.Fields(image, new[] { "url" }, "detail");
            if (image.ContainsKey("detail") && !new[] { "auto", "low", "high" }.Contains(image["detail"] as string))
                throw new InvalidDataException();
            var url = image["url"] as string;
            if (url == null) throw new InvalidDataException();
            int comma = url.IndexOf(',');
            if (comma < 0 || comma > 32) throw new InvalidDataException();
            string mime = url.Substring(0, comma);
            if (!new[] { "data:image/png;base64", "data:image/jpeg;base64", "data:image/webp;base64", "data:image/gif;base64" }.Contains(mime))
                throw new InvalidDataException();
            if (url.Length - comma - 1 > 16 * 1024 * 1024) throw new BodyTooLargeException();
            byte[] bytes;
            try { bytes = Convert.FromBase64String(url.Substring(comma + 1)); }
            catch (FormatException) { throw new InvalidDataException(); }
            try
            {
                if (bytes.Length < 12) throw new InvalidDataException();
                bool valid = mime == "data:image/png;base64" ? bytes.Take(8).SequenceEqual(new byte[] {137,80,78,71,13,10,26,10})
                    : mime == "data:image/jpeg;base64" ? bytes[0] == 255 && bytes[1] == 216 && bytes[2] == 255
                    : mime == "data:image/gif;base64" ? new[] { "GIF87a", "GIF89a" }.Contains(Encoding.ASCII.GetString(bytes,0,6))
                    : Encoding.ASCII.GetString(bytes,0,4) == "RIFF" && Encoding.ASCII.GetString(bytes,8,4) == "WEBP";
                if (!valid) throw new InvalidDataException();
            }
            finally { Array.Clear(bytes, 0, bytes.Length); }
        }

        private static void ValidateContent(object content, bool allowImages)
        {
            if (content is string)
            {
                if (((string)content).Length > Protocol.MaxGoInputBytes) throw new BodyTooLargeException();
                return;
            }
            object[] parts = Protocol.Array(content);
            if (parts.Length == 0 || parts.Length > 256) throw new InvalidDataException();
            foreach (object rawPart in parts)
            {
                var part = Protocol.Object(rawPart);
                if (allowImages && "image_url".Equals(Protocol.Get(part, "type")))
                {
                    ValidateInlineImage(part);
                    continue;
                }
                Protocol.Fields(part, new[] { "type", "text" });
                if (!"text".Equals(part["type"]) || !ShortString(part["text"], Protocol.MaxGoInputBytes)) throw new InvalidDataException();
            }
        }

        private static void ValidateTools(object[] tools)
        {
            if (tools.Length > MaxTools) throw new InvalidDataException();
            var names = new HashSet<string>(StringComparer.Ordinal);
            foreach (object rawTool in tools)
            {
                var tool = Protocol.Object(rawTool);
                Protocol.Fields(tool, new[] { "type", "function" });
                if (!"function".Equals(tool["type"])) throw new InvalidDataException();
                var function = Protocol.Object(tool["function"]);
                Protocol.Fields(function, new[] { "name", "parameters" }, "description", "strict");
                string name = function["name"] as string;
                if (!ValidFunctionName(name) || !names.Add(name)) throw new InvalidDataException();
                if (function.ContainsKey("description") && !ShortString(function["description"], 4096)) throw new InvalidDataException();
                if (function.ContainsKey("strict") && !(function["strict"] is bool)) throw new InvalidDataException();
                ValidateJsonValue(function["parameters"], 0);
            }
        }

        private static void ValidateToolChoice(object choice)
        {
            if (choice is string)
            {
                if (!(choice as string == "auto" || (string)choice == "none" || (string)choice == "required"))
                    throw new InvalidDataException();
                return;
            }
            var value = Protocol.Object(choice);
            Protocol.Fields(value, new[] { "type", "function" });
            if (!"function".Equals(value["type"])) throw new InvalidDataException();
            var function = Protocol.Object(value["function"]);
            Protocol.Fields(function, new[] { "name" });
            if (!ValidFunctionName(function["name"] as string)) throw new InvalidDataException();
        }

        private static void ValidateStop(object stop)
        {
            if (stop is string) { if (((string)stop).Length > 256) throw new InvalidDataException(); return; }
            object[] values = Protocol.Array(stop);
            if (values.Length == 0 || values.Length > 4 || values.Any(value => !ShortString(value, 256))) throw new InvalidDataException();
        }

        private static void ValidateTokenCount(object value)
        {
            if (!(value is int) || (int)value < 1 || (int)value > Protocol.MaxOutputTokens) throw new InvalidDataException();
        }

        private static void ValidateNumber(object value, double minimum, double maximum)
        {
            double number;
            try { number = Convert.ToDouble(value, CultureInfo.InvariantCulture); }
            catch { throw new InvalidDataException(); }
            if (double.IsNaN(number) || double.IsInfinity(number) || number < minimum || number > maximum) throw new InvalidDataException();
        }

        private static bool ValidFunctionName(string value)
        {
            return value != null && FunctionName.IsMatch(value);
        }

        private static bool ShortString(object value, int maximum)
        {
            return value is string && ((string)value).Length <= maximum && !((string)value).Any(character => character == '\0');
        }

        private static void ValidateJsonValue(object value, int depth)
        {
            if (depth > 24) throw new InvalidDataException();
            if (value == null || value is string || value is bool || value is int || value is long || value is decimal || value is double) return;
            var map = value as Dictionary<string, object>;
            if (map != null)
            {
                if (map.Count > 256) throw new InvalidDataException();
                foreach (var field in map)
                {
                    if (field.Key.Length == 0 || field.Key.Length > 256 || field.Key.IndexOf('\0') >= 0)
                        throw new InvalidDataException();
                    ValidateJsonValue(field.Value, depth + 1);
                }
                return;
            }
            var items = value as object[];
            if (items != null)
            {
                if (items.Length > 4096) throw new InvalidDataException();
                foreach (object item in items) ValidateJsonValue(item, depth + 1);
                return;
            }
            throw new InvalidDataException();
        }
    }
}
