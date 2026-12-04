using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace AiRule.Sol.Windows
{
    internal sealed class OpenCodeGoUpstream : IDisposable
    {
        private static readonly Uri UsageEndpoint = new Uri("https://opencode.ai/inference/go/v1/usage");
        private static readonly Uri ChatEndpoint = new Uri("https://opencode.ai/inference/go/openai/v1/chat/completions");
        private const int UsageTimeoutMs = 15000;
        private readonly int inferenceTimeoutMs;
        private readonly HttpClient http;

        internal OpenCodeGoUpstream(HttpMessageHandler handler, int inferenceTimeoutMs = Protocol.GoInferenceTimeoutMs)
        {
            if (inferenceTimeoutMs <= 0 || inferenceTimeoutMs > Protocol.GoInferenceTimeoutMs)
                throw new ArgumentOutOfRangeException("inferenceTimeoutMs");
            this.inferenceTimeoutMs = inferenceTimeoutMs;
            http = new HttpClient(handler) { Timeout = Timeout.InfiniteTimeSpan };
        }

        internal static HttpClientHandler CreateHandler()
        {
            // Fixed official host, system certificate/hostname validation, and no
            // proxy, ambient credentials, cookies, decompression, or redirects.
            ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
            return new HttpClientHandler {
                AllowAutoRedirect = false, UseProxy = false, UseCookies = false, UseDefaultCredentials = false,
                AutomaticDecompression = DecompressionMethods.None, MaxResponseHeadersLength = 16
            };
        }

        internal async Task<byte[]> ValidateCredential(byte[] key, CancellationToken cancellation)
        {
            var usage = await GetUsage(key, cancellation, true).ConfigureAwait(false);
            return usage;
        }

        internal async Task<byte[]> Usage(byte[] key, CancellationToken cancellation)
        {
            return await GetUsage(key, cancellation, false).ConfigureAwait(false);
        }

        private async Task<byte[]> GetUsage(byte[] key, CancellationToken cancellation, bool requireValidMeter)
        {
            bool started = false;
            using (var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellation))
            using (var message = new HttpRequestMessage(HttpMethod.Get, UsageEndpoint))
            {
                timeout.CancelAfter(UsageTimeoutMs);
                try
                {
                    timeout.Token.ThrowIfCancellationRequested();
                    message.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
                    message.Headers.ConnectionClose = true;
                    message.Headers.Authorization = new AuthenticationHeaderValue("Bearer", Encoding.ASCII.GetString(key));
                    message.Headers.UserAgent.ParseAdd("ai-rule-dsh-runtime/1");
                    started = true;
                    using (var response = await http.SendAsync(message, HttpCompletionOption.ResponseHeadersRead, timeout.Token).ConfigureAwait(false))
                    using (timeout.Token.Register(response.Dispose))
                    {
                        if ((int)response.StatusCode == 401)
                            return Protocol.Error(401, "OPENCODE_GO_CREDENTIAL_INVALID");
                        if ((int)response.StatusCode == 403) return Protocol.Error(403, "OPENCODE_GO_UPSTREAM_HTTP");
                        if ((int)response.StatusCode == 429) return Protocol.Error("OPENCODE_GO_UPSTREAM_RATE_LIMITED");
                        if ((int)response.StatusCode >= 300 && (int)response.StatusCode <= 599)
                            return Protocol.Error((int)response.StatusCode, "OPENCODE_GO_UPSTREAM_HTTP");
                        if ((int)response.StatusCode != 200 || response.Content == null || response.Content.Headers.ContentLength > OpenCodeGo.MaxUsageBytes)
                            return Protocol.Error("OPENCODE_GO_UPSTREAM_UNKNOWN");
                        using (var stream = await response.Content.ReadAsStreamAsync().ConfigureAwait(false))
                        {
                            byte[] data = await Protocol.ReadBounded(stream, OpenCodeGo.MaxUsageBytes, timeout.Token).ConfigureAwait(false);
                            try
                            {
                                var usage = OpenCodeGo.ValidateUsage(data, key, requireValidMeter);
                                byte[] reply = Protocol.SuccessGo(usage);
                                Array.Clear(data, 0, data.Length);
                                return reply;
                            }
                            catch (Exception)
                            {
                                Array.Clear(data, 0, data.Length);
                                return Protocol.Error("OPENCODE_GO_UPSTREAM_UNKNOWN");
                            }
                        }
                    }
                }
                catch (Exception)
                {
                    return Protocol.Error(started ? "OPENCODE_GO_UPSTREAM_UNKNOWN" : "OPENCODE_GO_UPSTREAM_UNAVAILABLE");
                }
            }
        }

        internal async Task<byte[]> Infer(byte[] body, byte[] key, string sessionId, CancellationToken cancellation)
        {
            bool started = false;
            using (var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellation))
            using (var message = new HttpRequestMessage(HttpMethod.Post, ChatEndpoint))
            {
                timeout.CancelAfter(inferenceTimeoutMs);
                try
                {
                    timeout.Token.ThrowIfCancellationRequested();
                    if (OpenCodeGo.ContainsSecret(body, key)) return Protocol.Error("BROKER_POLICY_DENIED");
                    message.Content = new ByteArrayContent(body);
                    message.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
                    message.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue(OpenCodeGo.ContentType));
                    message.Headers.ConnectionClose = true;
                    message.Headers.Authorization = new AuthenticationHeaderValue("Bearer", Encoding.ASCII.GetString(key));
                    message.Headers.Add("x-opencode-session", sessionId);
                    message.Headers.UserAgent.ParseAdd("ai-rule-dsh-runtime/1");
                    started = true;
                    using (var response = await http.SendAsync(message, HttpCompletionOption.ResponseHeadersRead, timeout.Token).ConfigureAwait(false))
                    using (timeout.Token.Register(response.Dispose))
                    {
                        int status = (int)response.StatusCode;
                        if (status == 401) return Protocol.Error(401, "OPENCODE_GO_CREDENTIAL_INVALID");
                        if (status == 403) return Protocol.Error(403, "OPENCODE_GO_UPSTREAM_HTTP");
                        if (status == 429) return Protocol.Error("OPENCODE_GO_UPSTREAM_RATE_LIMITED");
                        if (status >= 300 && status <= 599) return Protocol.Error(status, "OPENCODE_GO_UPSTREAM_HTTP");
                        if (status != 200 || response.Content == null || response.Content.Headers.ContentLength > Protocol.MaxGoResponseBytes)
                            return Protocol.Error("OPENCODE_GO_RESPONSE_INVALID");
                        string contentType = response.Content.Headers.ContentType == null ? null : response.Content.Headers.ContentType.MediaType;
                        if (!OpenCodeGo.ContentType.Equals(contentType, StringComparison.OrdinalIgnoreCase))
                            return Protocol.Error("OPENCODE_GO_RESPONSE_INVALID");
                        byte[] data;
                        using (var stream = await response.Content.ReadAsStreamAsync().ConfigureAwait(false))
                            data = await Protocol.ReadBounded(stream, Protocol.MaxGoResponseBytes, timeout.Token).ConfigureAwait(false);
                        try
                        {
                            string bodyText = ValidateSse(data, key);
                            byte[] reply = Protocol.SuccessGoStream(bodyText);
                            Array.Clear(data, 0, data.Length);
                            if (OpenCodeGo.ContainsSecret(reply, key))
                            {
                                Array.Clear(reply, 0, reply.Length);
                                return Protocol.Error("OPENCODE_GO_RESPONSE_INVALID");
                            }
                            return reply;
                        }
                        catch (Exception)
                        {
                            Array.Clear(data, 0, data.Length);
                            return Protocol.Error("OPENCODE_GO_RESPONSE_INVALID");
                        }
                    }
                }
                catch (BodyTooLargeException) { return Protocol.Error("OPENCODE_GO_RESPONSE_INVALID"); }
                catch (Exception)
                {
                    // Disposing a pending response can surface as either an I/O error or cancellation.
                    if (timeout.IsCancellationRequested && !cancellation.IsCancellationRequested)
                        return Protocol.Error("OPENCODE_GO_LOCAL_TIMEOUT");
                    return Protocol.Error(started ? "OPENCODE_GO_UPSTREAM_UNKNOWN" : "OPENCODE_GO_UPSTREAM_UNAVAILABLE");
                }
            }
        }

        private static string ValidateSse(byte[] data, byte[] key)
        {
            string text = Protocol.Utf8.GetString(data);
            if (text.IndexOf('\0') >= 0 || OpenCodeGo.ContainsSecret(data, key)) throw new InvalidDataException();
            string[] lines = text.Replace("\r\n", "\n").Replace('\r', '\n').Split('\n');
            var eventData = new List<string>();
            bool sawData = false;
            bool done = false;
            foreach (string line in lines)
            {
                if (line.Length == 0)
                {
                    if (eventData.Count > 0)
                    {
                        string payload = string.Join("\n", eventData);
                        if (payload == "[DONE]")
                        {
                            if (done) throw new InvalidDataException();
                            done = true;
                        }
                        else
                        {
                            if (done) throw new InvalidDataException();
                            var parsed = Protocol.Parse(Protocol.Utf8.GetBytes(payload), Protocol.MaxGoResponseBytes);
                            if (OpenCodeGo.ContainsSecret(parsed, key)) throw new InvalidDataException();
                            sawData = true;
                        }
                        eventData.Clear();
                    }
                    continue;
                }
                if (line.StartsWith(":", StringComparison.Ordinal)) continue; // SSE comment/heartbeat.
                if (done) throw new InvalidDataException();
                if (line.StartsWith("data:", StringComparison.Ordinal))
                {
                    string value = line.Substring(5);
                    if (value.StartsWith(" ", StringComparison.Ordinal)) value = value.Substring(1);
                    eventData.Add(value);
                }
                else if (!(line.StartsWith("event:", StringComparison.Ordinal) || line.StartsWith("id:", StringComparison.Ordinal) ||
                    line.StartsWith("retry:", StringComparison.Ordinal))) throw new InvalidDataException();
            }
            if (eventData.Count > 0)
            {
                string payload = string.Join("\n", eventData);
                if (payload == "[DONE]" && !done) done = true;
                else if (payload != "[DONE]" && !done)
                {
                    var parsed = Protocol.Parse(Protocol.Utf8.GetBytes(payload), Protocol.MaxGoResponseBytes);
                    if (OpenCodeGo.ContainsSecret(parsed, key)) throw new InvalidDataException();
                    sawData = true;
                }
                else throw new InvalidDataException();
            }
            if (!sawData || !done) throw new InvalidDataException();
            return text;
        }

        public void Dispose() { http.Dispose(); }
    }
}
