param(
  [Parameter(Mandatory = $true)]
  [string]$ConfigPath,
  [switch]$AllowLocalTestEndpoint
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Net.Http
$config = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
$relayToken = [Console]::In.ReadLine()
if ([String]::IsNullOrWhiteSpace($relayToken) -or $relayToken.Length -lt 40) {
  throw 'Relay bootstrap authentication material is missing or too short.'
}

$source = @'
using System;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

public static class SMOWindowsStoreRelay
{
    private const int MaxInferenceBytes = 32 * 1024 * 1024;
    private const int MaxControlBytes = 64 * 1024;
    private const int MaxConcurrent = 8;
    private static readonly SemaphoreSlim Slots = new SemaphoreSlim(MaxConcurrent, MaxConcurrent);

    private static string NormalizeThumbprint(string value)
    {
        return new string((value ?? "").Where(Uri.IsHexDigit).ToArray()).ToUpperInvariant();
    }

    private static bool FixedTimeEquals(string a, string b)
    {
        if (a == null || b == null) return false;
        int diff = a.Length ^ b.Length;
        int max = Math.Max(a.Length, b.Length);
        for (int i = 0; i < max; i++)
        {
            char ca = i < a.Length ? a[i] : (char)0;
            char cb = i < b.Length ? b[i] : (char)0;
            diff |= ca ^ cb;
        }
        return diff == 0;
    }

    private static bool HasClientAuthAndSigning(X509Certificate2 cert)
    {
        bool eku = false;
        bool digitalSignature = false;
        foreach (X509Extension extension in cert.Extensions)
        {
            if (extension.Oid != null && extension.Oid.Value == "2.5.29.37")
            {
                var usage = extension as X509EnhancedKeyUsageExtension;
                if (usage != null)
                    eku = usage.EnhancedKeyUsages.Cast<Oid>().Any(x => x.Value == "1.3.6.1.5.5.7.3.2");
            }
            if (extension.Oid != null && extension.Oid.Value == "2.5.29.15")
            {
                var usage = extension as X509KeyUsageExtension;
                if (usage != null)
                    digitalSignature = (usage.KeyUsages & X509KeyUsageFlags.DigitalSignature) != 0;
            }
        }
        return eku && digitalSignature;
    }

    private static X509Certificate2 LoadClientCertificate(string thumbprint)
    {
        string expected = NormalizeThumbprint(thumbprint);
        if (expected.Length != 40) throw new InvalidOperationException("Client certificate thumbprint must be SHA-1 hex.");
        using (var store = new X509Store(StoreName.My, StoreLocation.CurrentUser))
        {
            store.Open(OpenFlags.ReadOnly | OpenFlags.OpenExistingOnly);
            var matches = store.Certificates.Find(X509FindType.FindByThumbprint, expected, false);
            if (matches.Count != 1) throw new InvalidOperationException("Exactly one matching CurrentUser My client certificate is required.");
            var cert = new X509Certificate2(matches[0]);
            if (!cert.HasPrivateKey) throw new InvalidOperationException("Client certificate has no accessible private key.");
            if (DateTime.UtcNow < cert.NotBefore.ToUniversalTime() || DateTime.UtcNow >= cert.NotAfter.ToUniversalTime())
                throw new InvalidOperationException("Client certificate is outside its validity period.");
            if (!HasClientAuthAndSigning(cert)) throw new InvalidOperationException("Client certificate lacks clientAuth EKU or digitalSignature usage.");
            return cert;
        }
    }

    private static int ChoosePort()
    {
        var probe = new TcpListener(IPAddress.Loopback, 0);
        probe.Start();
        int port = ((IPEndPoint)probe.LocalEndpoint).Port;
        probe.Stop();
        return port;
    }

    private static bool IsLoopback(HttpListenerContext context)
    {
        return context.Request.RemoteEndPoint != null &&
            IPAddress.IsLoopback(context.Request.RemoteEndPoint.Address);
    }

    private static void WriteTelemetry(string eventName, int status, long bytes)
    {
        Console.Out.WriteLine("TELEMETRY " + DateTime.UtcNow.ToString("o") +
            " event=" + eventName + " status=" + status + " bytes=" + bytes);
        Console.Out.Flush();
    }

    private static void WriteJson(HttpListenerContext context, int status, string json)
    {
        byte[] bytes = Encoding.UTF8.GetBytes(json);
        context.Response.StatusCode = status;
        context.Response.ContentType = "application/json";
        context.Response.ContentLength64 = bytes.Length;
        context.Response.Headers["Cache-Control"] = "no-store";
        context.Response.Headers["X-Content-Type-Options"] = "nosniff";
        context.Response.Close(bytes, false);
    }

    private static byte[] ReadBounded(HttpListenerRequest request, int maxBytes)
    {
        if (request.Headers["Transfer-Encoding"] != null)
            throw new InvalidDataException("Transfer-Encoding is not supported.");
        if (request.ContentLength64 <= 0 || request.ContentLength64 > maxBytes)
            throw new InvalidDataException("Request size is outside configured bounds.");
        using (var memory = new MemoryStream())
        {
            byte[] buffer = new byte[65536];
            int read;
            while ((read = request.InputStream.Read(buffer, 0, buffer.Length)) > 0)
            {
                if (memory.Length + read > maxBytes)
                    throw new InvalidDataException("Request size exceeds configured bounds.");
                memory.Write(buffer, 0, read);
            }
            if (memory.Length != request.ContentLength64)
                throw new InvalidDataException("Request body ended before Content-Length.");
            return memory.ToArray();
        }
    }

    private static bool IsTicketPath(string path)
    {
        return System.Text.RegularExpressions.Regex.IsMatch(
            path,
            "^/v1/smo/tickets/[A-Za-z0-9_-]{16,96}$",
            System.Text.RegularExpressions.RegexOptions.CultureInvariant
        );
    }

    private static async Task Handle(
        HttpListenerContext context,
        HttpClient client,
        string upstream,
        string token,
        CancellationToken shutdown)
    {
        long bytes = 0;
        bool responseStarted = false;
        bool inference = false;
        bool ticketRead = false;

        if (!IsLoopback(context))
        {
            WriteJson(context, 403, "{\"error\":\"loopback_only\"}");
            WriteTelemetry("reject_non_loopback", 403, 0);
            return;
        }

        string path = context.Request.Url.AbsolutePath;
        string method = context.Request.HttpMethod;
        if (context.Request.Url.Query.Length != 0 ||
            context.Request.Url.Fragment.Length != 0 ||
            !String.Equals(context.Request.RawUrl, path, StringComparison.Ordinal))
        {
            WriteJson(context, 404, "{\"error\":\"not_found\"}");
            WriteTelemetry("reject_noncanonical", 404, 0);
            return;
        }

        if (path == "/health" && method == "GET")
        {
            if (!FixedTimeEquals(token, context.Request.Headers["X-SMO-Relay-Token"]))
            {
                WriteJson(context, 401, "{\"error\":\"unauthorized\"}");
                WriteTelemetry("reject_auth", 401, 0);
                return;
            }
            WriteJson(context, 200, "{\"ok\":true,\"transport\":\"mtls\",\"listener\":\"loopback\"}");
            WriteTelemetry("health", 200, 0);
            return;
        }

        bool gatewayHealth = path == "/v1/smo/health" && method == "GET";
        inference = path == "/v1/chat/completions" && method == "POST";
        ticketRead = method == "GET" && IsTicketPath(path);
        bool controlPost = method == "POST" && (
            path == "/v1/smo/admit" ||
            path == "/v1/smo/renew" ||
            path == "/v1/smo/release" ||
            path == "/v1/smo/cancel"
        );

        if (!inference && !ticketRead && !controlPost && !gatewayHealth)
        {
            WriteJson(context, 404, "{\"error\":\"not_found\"}");
            WriteTelemetry("reject_route", 404, 0);
            return;
        }

        if (!FixedTimeEquals(token, context.Request.Headers["X-SMO-Relay-Token"]))
        {
            WriteJson(context, 401, "{\"error\":\"unauthorized\"}");
            WriteTelemetry("reject_auth", 401, 0);
            return;
        }

        if (inference)
        {
            string[] requiredHeaders = {
                "X-Jarvis-Lease-ID", "X-Jarvis-Session-ID",
                "X-Jarvis-Fence", "X-Jarvis-Capability"
            };
            foreach (string header in requiredHeaders)
            {
                if (String.IsNullOrWhiteSpace(context.Request.Headers[header]))
                {
                    WriteJson(context, 403, "{\"error\":\"admission_headers_required\"}");
                    WriteTelemetry("reject_admission_headers", 403, 0);
                    return;
                }
            }
        }

        if (ticketRead && String.IsNullOrWhiteSpace(context.Request.Headers["X-Jarvis-Session-ID"]))
        {
            WriteJson(context, 403, "{\"error\":\"session_header_required\"}");
            WriteTelemetry("reject_session_header", 403, 0);
            return;
        }

        if ((inference || controlPost) &&
            !String.Equals(context.Request.ContentType, "application/json", StringComparison.OrdinalIgnoreCase))
        {
            WriteJson(context, 415, "{\"error\":\"json_required\"}");
            WriteTelemetry("reject_content_type", 415, 0);
            return;
        }

        if (!Slots.Wait(0))
        {
            WriteJson(context, 503, "{\"error\":\"relay_busy\"}");
            WriteTelemetry("reject_capacity", 503, 0);
            return;
        }

        try
        {
            byte[] body = null;
            if (inference || controlPost)
            {
                try { body = ReadBounded(context.Request, inference ? MaxInferenceBytes : MaxControlBytes); }
                catch (InvalidDataException)
                {
                    WriteJson(context, 413, "{\"error\":\"request_too_large_or_invalid\"}");
                    WriteTelemetry("reject_body", 413, 0);
                    return;
                }
            }

            HttpMethod upstreamMethod = method == "GET" ? HttpMethod.Get : HttpMethod.Post;
            string upstreamPath = gatewayHealth ? "/health" : path;
            using (var request = new HttpRequestMessage(upstreamMethod, upstream + upstreamPath))
            using (var cancellation = CancellationTokenSource.CreateLinkedTokenSource(shutdown))
            {
                if (body != null)
                {
                    var content = new ByteArrayContent(body);
                    content.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("application/json");
                    request.Content = content;
                }

                if (inference)
                {
                    request.Headers.Accept.ParseAdd("text/event-stream");
                    request.Headers.Accept.ParseAdd("application/json");
                    request.Headers.TryAddWithoutValidation("Accept-Encoding", "identity");
                    string[] forwarded = {
                        "X-Jarvis-Lease-ID", "X-Jarvis-Session-ID",
                        "X-Jarvis-Fence", "X-Jarvis-Capability"
                    };
                    foreach (string header in forwarded)
                        request.Headers.TryAddWithoutValidation(header, context.Request.Headers[header]);
                }
                else if (ticketRead)
                {
                    request.Headers.Accept.ParseAdd("application/json");
                    request.Headers.TryAddWithoutValidation(
                        "X-Jarvis-Session-ID",
                        context.Request.Headers["X-Jarvis-Session-ID"]
                    );
                }
                else
                {
                    request.Headers.Accept.ParseAdd("application/json");
                }

                cancellation.CancelAfter(TimeSpan.FromMinutes(5));
                try
                {
                    using (HttpResponseMessage response = await client.SendAsync(
                        request, HttpCompletionOption.ResponseHeadersRead, cancellation.Token))
                    {
                        context.Response.StatusCode = (int)response.StatusCode;
                        string contentType = response.Content.Headers.ContentType == null
                            ? "application/octet-stream"
                            : response.Content.Headers.ContentType.ToString();
                        context.Response.ContentType = contentType;
                        context.Response.Headers["Cache-Control"] = "no-store";

                        System.Collections.Generic.IEnumerable<string> requestIds;
                        if (response.Headers.TryGetValues("X-Request-ID", out requestIds))
                        {
                            string requestId = requestIds.FirstOrDefault();
                            if (!String.IsNullOrEmpty(requestId))
                                context.Response.Headers["X-Request-ID"] = requestId.Substring(0, Math.Min(256, requestId.Length));
                        }

                        long? length = response.Content.Headers.ContentLength;
                        if (length.HasValue) context.Response.ContentLength64 = length.Value;
                        else context.Response.SendChunked = true;
                        responseStarted = true;

                        using (Stream input = await response.Content.ReadAsStreamAsync())
                        {
                            byte[] buffer = new byte[65536];
                            int read;
                            while ((read = await input.ReadAsync(buffer, 0, buffer.Length, cancellation.Token)) > 0)
                            {
                                bytes += read;
                                await context.Response.OutputStream.WriteAsync(buffer, 0, read, cancellation.Token);
                                await context.Response.OutputStream.FlushAsync(cancellation.Token);
                            }
                        }

                        context.Response.Close();
                        WriteTelemetry(inference ? "inference_complete" : "control_complete", (int)response.StatusCode, bytes);
                    }
                }
                catch (Exception)
                {
                    cancellation.Cancel();
                    if (!responseStarted)
                    {
                        try { WriteJson(context, 502, "{\"error\":\"gateway_unavailable_or_uncertain\"}"); } catch { }
                        WriteTelemetry("upstream_error", 502, bytes);
                    }
                    else
                    {
                        try { context.Response.Abort(); } catch { }
                        WriteTelemetry("downstream_or_stream_error", 502, bytes);
                    }
                }
            }
        }
        finally
        {
            Slots.Release();
        }
    }

    public static void Run(
        string upstreamBaseUrl,
        string clientThumbprint,
        string serverThumbprint,
        int requestedPort,
        string token,
        bool allowLocalTestEndpoint)
    {
        Uri upstreamUri;
        if (!Uri.TryCreate(upstreamBaseUrl, UriKind.Absolute, out upstreamUri) ||
            upstreamUri.Scheme != Uri.UriSchemeHttps ||
            upstreamUri.UserInfo.Length != 0 ||
            upstreamUri.Query.Length != 0 ||
            upstreamUri.Fragment.Length != 0 ||
            (upstreamUri.AbsolutePath != "/" && upstreamUri.AbsolutePath != ""))
            throw new InvalidOperationException("Upstream must be a bare HTTPS origin without credentials, path, query, or fragment.");

        IPAddress upstreamIp;
        bool isTailscale = IPAddress.TryParse(upstreamUri.Host, out upstreamIp) &&
            upstreamIp.AddressFamily == AddressFamily.InterNetwork &&
            upstreamIp.GetAddressBytes()[0] == 100 &&
            upstreamIp.GetAddressBytes()[1] >= 64 &&
            upstreamIp.GetAddressBytes()[1] <= 127;

        bool localTest = allowLocalTestEndpoint &&
            String.Equals(upstreamUri.Host, "localhost", StringComparison.OrdinalIgnoreCase);
        if (!isTailscale && !localTest)
            throw new InvalidOperationException("Production upstream must be an explicit Tailscale CGNAT address.");
        if (isTailscale && upstreamUri.Port != 7443)
            throw new InvalidOperationException("Production gateway port must be 7443.");

        if (requestedPort < 0 || requestedPort > 65535)
            throw new InvalidOperationException("Invalid relay listen port.");

        int port = requestedPort == 0 ? ChoosePort() : requestedPort;
        X509Certificate2 clientCert = LoadClientCertificate(clientThumbprint);
        string expectedServerThumbprint = NormalizeThumbprint(serverThumbprint);
        if (expectedServerThumbprint.Length != 40)
            throw new InvalidOperationException("Server certificate thumbprint must be SHA-1 hex.");

        var handler = new HttpClientHandler();
        handler.UseProxy = false;
        handler.AllowAutoRedirect = false;
        handler.ClientCertificateOptions = ClientCertificateOption.Manual;
        handler.ClientCertificates.Add(clientCert);
        handler.ServerCertificateCustomValidationCallback = delegate(
            HttpRequestMessage request, X509Certificate2 certificate,
            X509Chain chain, SslPolicyErrors errors)
        {
            bool chainOnlyFailure = errors == SslPolicyErrors.RemoteCertificateChainErrors;
            bool acceptableErrors = errors == SslPolicyErrors.None ||
                (localTest && chainOnlyFailure);
            return acceptableErrors &&
                certificate != null &&
                String.Equals(NormalizeThumbprint(certificate.Thumbprint), expectedServerThumbprint, StringComparison.Ordinal);
        };

        using (var client = new HttpClient(handler))
        using (var listener = new HttpListener())
        using (var shutdown = new CancellationTokenSource())
        {
            client.Timeout = Timeout.InfiniteTimeSpan;
            listener.Prefixes.Add("http://127.0.0.1:" + port + "/");
            listener.Start();

            Console.Out.WriteLine("READY " + port);
            Console.Out.Flush();

            Task.Run(() =>
            {
                string command;
                while ((command = Console.In.ReadLine()) != null)
                {
                    if (String.Equals(command, "STOP", StringComparison.Ordinal))
                    {
                        shutdown.Cancel();
                        try { listener.Stop(); } catch { }
                        break;
                    }
                }
            });

            Console.CancelKeyPress += delegate(object sender, ConsoleCancelEventArgs e)
            {
                e.Cancel = true;
                shutdown.Cancel();
                try { listener.Stop(); } catch { }
            };

            while (!shutdown.IsCancellationRequested)
            {
                HttpListenerContext context;
                try { context = listener.GetContext(); }
                catch (HttpListenerException) { break; }
                catch (ObjectDisposedException) { break; }
                Task.Run(() => Handle(
                    context, client, upstreamUri.GetLeftPart(UriPartial.Authority),
                    token, shutdown.Token
                ));
            }

            try { listener.Stop(); } catch { }
        }

        clientCert.Dispose();
    }
}
'@

$httpAssembly = [System.Net.Http.HttpClient].Assembly.Location
Add-Type -TypeDefinition $source -Language CSharp -ReferencedAssemblies @($httpAssembly)
$port = if ($null -eq $config.listenPort) { 0 } else { [int]$config.listenPort }
[SMOWindowsStoreRelay]::Run(
  [string]$config.upstreamBaseUrl,
  [string]$config.clientCertificateThumbprint,
  [string]$config.serverCertificateThumbprint,
  $port,
  $relayToken,
  [bool]$AllowLocalTestEndpoint
)
