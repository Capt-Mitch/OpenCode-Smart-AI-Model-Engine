# Windows certificate-store mTLS relay â€” baseline design and evidence

**Status:** implemented in the distribution candidate; pre-release only
**Observed/tested:** 2026-12-01 on Dragon1, Windows
**Activation:** disabled; no production approval
**Scope:** OpenCode child model requests and Serenity SMO control-plane/inference gateway transport

## 1. Why the relay exists

The OpenCode 2.4.2 plugin SDK exposes the session-level model.request hook. The hook can rewrite the request base URL and headers, but the plugin process does not have a supported way to attach a Windows certificate-store private key to its outbound HTTP request.

The relay is the local trust-boundary adapter:

1. The plugin starts a short-lived PowerShell/.NET process.
2. The process selects one explicitly configured client certificate from CurrentUser\My.
3. The private key is used by HttpClient through the Windows certificate provider; it is not exported by the relay.
4. The relay establishes HTTPS to the configured Serenity Tailscale gateway, validates the Windows trust chain and hostname, and also pins the expected server certificate thumbprint.
5. OpenCode model.request events for admitted child sessions are rewritten to the loopback listener.
6. The relay forwards only the fixed SMO route allowlist and explicitly approved headers.

This relay is not a substitute for the Serenity gateway. The gateway remains the authoritative admission/fencing enforcement point.

## 2. Trust boundaries

### OpenCode plugin

- Relay activation requires an explicit gatewayRelay.enabled=true option.
- The option schema defaults to disabled.
- A relay is considered usable only after its authenticated local health check and the remote gateway health check succeed.
- Remote health must report service_operational=true, direct_strata_bypass_blocked=true, and production_ready=true.
- If these conditions are not met, local models are excluded from ranking. No direct Strata fallback is attempted.
- The model.request hook applies only to an exact child session ID, provider ID, and model ID that already hold a granted remote lease.
- Unrelated model requests are not modified.
- A mismatched model identity or unsupported request kind fails closed.

### Loopback relay

- Listener binds only to 127.0.0.1.
- Listener uses an ephemeral port selected at process start.
- A 256-bit random bearer value is generated in the plugin process and delivered to the relay over stdin.
- The bearer is never placed in process arguments, relay configuration, logs, or telemetry.
- The relay compares the bearer using a fixed-time string comparison.
- Non-loopback peers are rejected.
- Only the health, coordinator admit/renew/release/cancel, ticket-read, gateway-health, and chat-completion routes are accepted.
- Query strings, fragments, noncanonical paths, unapproved methods, and unsupported routes are rejected.
- Request bodies are bounded: 64 KiB for control-plane JSON and 32 MiB for inference JSON.
- Chunked/unknown-length request bodies are rejected.
- Inference requires lease ID, session ID, fencing token, and capability headers.
- Only those four admission headers are forwarded for inference. The local bearer and arbitrary Authorization/custom headers are not forwarded.
- Ticket reads forward only the owning session ID.
- The relay does not retry an ambiguous inference request.

### Serenity gateway

The relay does not decide whether a lease is valid. The gateway must validate the mTLS principal, session ownership, model allowlist, lease state, capability, and monotonically increasing fencing token before forwarding inference to Strata.

Direct Strata access must be denied outside the enforcing gateway before global single-flight can be claimed. That network/service enforcement is not yet implemented or proven.

## 3. Certificate handling

Configuration contains certificate thumbprints, not private keys or passwords.

Client certificate requirements:
- present in the current Windows user's CurrentUser\My store;
- accessible private key;
- valid current validity interval;
- Client Authentication EKU;
- digitalSignature key usage;
- exactly one certificate matching the configured thumbprint.

Server certificate requirements in production:
- HTTPS URL is a bare origin, with no userinfo, path, query, or fragment;
- upstream address is in 100.64.0.0/10 and port 7443;
- Windows chain validation succeeds;
- certificate hostname validation succeeds;
- certificate thumbprint equals the configured pin.

The production plugin never enables the local-test certificate exception. The test-only exception is accepted only for localhost, only when the only TLS policy error is an untrusted chain, and only when the exact certificate thumbprint and hostname still match. The test exception does not disable hostname checks or thumbprint pinning.

Certificate enrollment, renewal/rotation automation, revocation/CRL checking, and secure server-CA distribution remain release blockers.

## 4. Route allowlist

Local listener routes:

| Local route | Method | Remote route | Purpose |
|---|---|---|---|
| /health | GET | local only | authenticated relay liveness |
| /v1/smo/health | GET | /health | authoritative gateway readiness |
| /v1/smo/admit | POST | same | obtain or retrieve idempotent admission |
| /v1/smo/renew | POST | same | renew lease and rotate capability |
| /v1/smo/release | POST | same | release after confirmed child drain |
| /v1/smo/cancel | POST | same | cancel only the caller's queued ticket |
| /v1/smo/tickets/{id} | GET | same | owner-bound queue ticket polling |
| /v1/chat/completions | POST | same | fenced inference request and streaming response |

No arbitrary upstream URL, host, method, or path is accepted.

## 5. Admission lifecycle

1. Create the child session with the selected provider/model identity.
2. Obtain an authoritative Serenity admission using an idempotency key and bounded TTL.
3. If queued, poll the owner-bound ticket. On cancellation or timeout, cancel the ticket and reconcile the original idempotency key to detect a concurrent promotion.
4. Register the exact child session/provider/model route in the model.request router.
5. Start a renewal heartbeat. A renewed capability replaces the previous capability in the route registry.
6. Execute the child prompt through the OpenCode host.
7. On completion or failure, interrupt and wait for terminal confirmation where needed.
8. Stop renewal, remove the route, and release the remote lease only after the child is confirmed drained.
9. Release the local process lease only after the remote release is positively confirmed.

If terminal state cannot be confirmed, the route, renewal task, and local concurrency lease are retained. Plugin cleanup refuses to dispose the model.request hook or stop the relay while unresolved admitted child routes remain. If remote release cannot be confirmed after a child is drained, the local lease is retained for the lifetime of the plugin process and owner recovery is required.

An ambiguous admission request is not blindly retried. The idempotency key is reused to reconcile the original outcome.

## 6. Telemetry and privacy

The relay emits timestamped events with event name, HTTP status, and byte counts. It does not emit prompt bodies, response content, local bearer values, lease capabilities, client certificate private-key material, or arbitrary request headers.

The integration harness records synthetic request metadata only. It does not contact a real provider or send a real prompt.

## 7. Live Dragon1 integration evidence

The Windows-only integration harness was run on Dragon1 against a local TLS mock gateway:

- Temporary RSA CA, server, and client certificates were generated for the test.
- The client PFX was imported into CurrentUser\My without the Exportable flag.
- The harness explicitly inspected the imported RSA provider export policy and required a non-exportable private key before proceeding.
- The relay loaded the client certificate from CurrentUser\My and completed an mTLS handshake.
- The server hostname and exact certificate thumbprint were validated. The test-only local self-signed-chain exception was used; no test CA was installed into CurrentUser\Root.
- The mock gateway observed the expected client URI SAN.
- Gateway health, admission, ticket lookup, renewal, release, and streaming inference routes passed.
- The local bearer was not forwarded upstream.
- An arbitrary Authorization header was not forwarded upstream.
- An unauthenticated local health request was rejected.
- An unapproved route was rejected.
- SSE response bytes were identical from mock gateway through relay to the local client.
- Relay telemetry reported 200 and 97 response bytes for the synthetic stream.
- The relay was stopped, the ephemeral client certificate was removed, and no test root certificate was installed.

This is a live local TLS/process integration test. It is not evidence of connectivity to the real Serenity service, real certificate enrollment, or real OpenCode model.request execution.

## 8. Remaining gates

- Run the plugin inside a clean separate Windows account or VM and prove an actual OpenCode 2.4.2 child model request triggers model.request and reaches the relay.
- Provision and validate the real mTLS client certificate and trusted Serenity server chain without exporting private keys.
- Implement certificate revocation checking and rotation/re-enrollment.
- Start the Serenity coordinator/gateway only after direct-Strata bypass prevention is implemented.
- Verify remote health and actual lease admission/renew/release over the real Tailscale path.
- Prove stale fencing tokens are rejected at the gateway and direct Strata access is denied.
- Test cancellation, timeout, gateway restart, client crash, partition, delayed renewal, child-drain failure, and plugin unload while children remain active.
- Complete independent security review, rollback drill, and explicit owner approval.

Until these gates pass, the plugin remains disabled and the release decision remains NO-GO.
