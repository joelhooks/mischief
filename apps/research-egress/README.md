# Celld research egress

Keep `MISCHIEF_PEON_TOOLS=off` until the host proof passes. Celld v0.6.1 embeds V8 and does not consume workerd's network configuration. The pinned Alchemy provider only owns user `.service`, `.slice` and `.timer` units. Alchemy carries only the Worker's flag and proxy URL. Pennywise's desk runs the reviewed system-unit scripts under Servo's separate approval.

## Boundary

- The Worker sends GET only to `http://127.0.0.1:31890/research`. It puts the absolute target URL in `x-mischief-research-target`, not the proxy URL. A missing or different endpoint refuses tool calls. The Worker also sends the run's id in `x-mischief-research-run`, on DNS lookups and redirect hops too. There is no direct-fetch transport or Worker credential binding. The Cloudflare stack does not enable research. GitHub uses anonymous public reads; code search is unavailable.
- The proxy uses only its inherited IPv4 loopback listener. `IPAddressDeny=any` and `IPAddressAllow=localhost` are on the socket unit; the service has only denies. `systemd.resource-control(5)`, **IPAddressAllow=, IPAddressDeny=**, says: “the IP access list configured for the service is not applied to any sockets passed into the service via socket activation.” It also says the socket unit's list does not apply to sockets that the service creates. Putting the loopback allow on the service would allow outbound loopback too.
- The proxy asks systemd-resolved over `/run/systemd/resolve/io.systemd.Resolve` (AF_UNIX). It does not need access to a loopback DNS stub or tailnet DNS over IP. It validates every answer, then connects to a numeric address from that same answer set without a second DNS lookup. TLS still verifies the original hostname. The service's kernel filter is an independent fence. We checked its deny list against IANA's [IPv4](https://www.iana.org/assignments/iana-ipv4-special-registry/) and [IPv6](https://www.iana.org/assignments/iana-ipv6-special-registry/) special-purpose registries. The proxy explicitly denies the deprecated relay block `192.88.99.0/24` and other special-use ranges regardless of Python's `is_global`. Both filters deny the whole IETF protocol-assignment blocks, including their anycast exceptions; the proxy serves public web content, not those protocol endpoints. Treat missing cgroup filtering as a failed host proof, even if the application checks work.
- The proxy serves HTTPS/443 GETs only, with no cookies, forwarded credentials, or CONNECT. Both the Worker and proxy refuse target URLs over 2048 bytes. Python's `http.client` returns 3xx responses without following them. The proxy returns ordinary redirects to the Worker, which checks the URL and resolves the hostname again before asking the proxy for the next hop (at most five). That request has no Brave provider header. The proxy resolves and checks the destination again; an unmarked request to the Brave host is refused without reading or sending its key. A Brave API redirect never returns its Location. Each proxy request has a ten-second deadline and a 2 MiB body cap. The Worker's end-to-end deadline and extraction limits still apply.
- Only the exact Brave search host and path receive the credential. The proxy reads `$CREDENTIALS_DIRECTORY/MISCHIEF_BRAVE_KEY` inside the Brave request handler, not at server startup. It never exports it to the environment or hands it to a subprocess. It strips literal, percent-encoded and Base64 reflections before reshaping result text. It preserves line breaks so the Worker's redaction still sees an `Authorization:` line after a word. It does not forward Brave redirect locations, error bodies or upstream headers.
- Each request writes one JSON line to the unit journal, including rejected methods and malformed requests. It records the validated destination hostname (or `-`) as `host`, the `status`, the intended response-body byte count as `bytes`, whether a parsed provider header declared Brave as `brave`, and the Mischief run id as `run`. The flag records the declaration even if the request is rejected; it does not mean the proxy read or sent a key. The byte count does not confirm delivery. `run` is a log field, not a guard: anything on this host can send the header, so don't treat it as proof of who made a request. The proxy logs it only when there is exactly one value matching `^[a-z0-9][a-z0-9-]{0,63}$`, the same pattern as Mischief's `RunId`. Otherwise it logs `-` and serves the request as usual. An older Worker that sends no id also logs `-`. An older proxy ignores the header, so the Worker and proxy can be deployed in either order. The proxy never forwards the header to the destination. The journal never writes URL paths, query strings, raw headers, or keys. An address fence cannot prevent disclosure to a public host. Mischief therefore withholds research on every step of a run with any attached docs, including template inputs and named brief docs, and records the reason in the run journal.

## Install and credential custody (Pennywise desk and Lockjaw only)

Lockjaw streams the approved key from the secret store into the following root command on Pennywise. Do not put the plaintext in arguments, a file or the shell environment. Use a root-only staging path for the encrypted output, with no shell tracing. The encrypted credential is bound to the host key, not the TPM.

```sh
umask 077
install -d -o root -g root /etc/credstore.encrypted
sealed=$(mktemp /etc/credstore.encrypted/.MISCHIEF_BRAVE_KEY.XXXXXX)
systemd-creds encrypt --with-key=host --name=MISCHIEF_BRAVE_KEY - "$sealed" &&
  chmod 0600 "$sealed" &&
  mv -T "$sealed" /etc/credstore.encrypted/MISCHIEF_BRAVE_KEY
```

Systemd uses `LoadCredentialEncrypted` to present the credential to the `DynamicUser` service. Replacing the sealed file does not update the running service's credential directory. After Lockjaw reseals, restart only the proxy service (or stop it and let the socket activate it again), never celld.

From a root-owned staging copy of the reviewed commit, compare `units.sha256` with the review receipt and run `./install.sh`. It verifies the manifest, refuses a missing or incorrectly owned or permissioned sealed credential, installs the reviewed files, reloads the system manager, enables and starts only the socket, and prints the configured filter and listen properties. It does not seal the credential. If the proxy service was already running, stop it under the host approval and let the socket activate the reviewed code again before running the proof. A missing credential in an otherwise running unit refuses Brave before the upstream HTTPS request.

As root, run `/usr/local/libexec/mischief/check-credential.sh "$EXPECTED_SHA12"` with the digest prefix from Lockjaw's private receipt. It starts a one-shot DynamicUser unit with the same encrypted credential binding as the proxy, with no network, and prints only `sha12 match true` or `sha12 match false`. It exits nonzero on a mismatch or failed load. This checks what systemd hands to a newly started unit, not the credential already loaded by a running proxy; repeat after resealing and restart the proxy before enabling.

## Pre-enable proof (host desk only)

1. Record SHA-256 for `proxy.py`, both unit files, the reviewed off-state Alchemy plan and the staged `worker.mjs`. Record the public and effective Wrangler-config digests without printing the effective config. Verify listener and unit bytes against the review hashes; record the existing service PIDs. Confirm the system resolver's varlink socket is available. Use a synthetic credential first; no live credential belongs in proof commands or outputs.
2. Under separate host-change approval, install the reviewed artifacts and bring up only the proxy units while the Worker flag is still off. Confirm the only bound socket is `127.0.0.1:31890`. Record the socket's `Listen`, `IPAddressAllow` and `IPAddressDeny`, and the service's `ControlGroup`, `IPAddressAllow` and `IPAddressDeny` using `systemctl show`. With system privileges, use `bpftool cgroup show <cgroup-path> effective` to confirm actual ingress and egress attachments. Property readback alone is not evidence of enforcement.
3. In a disposable **system-manager** proof unit with the same outbound filter, show that safe direct connects are refused even without the Python policy. Use known-reachable, desk-owned listeners as positive controls before the filtered test. Cover IPv4 and IPv6 loopback, IPv4-mapped IPv6, the Docker and CI private ranges, tailnet, link-local/metadata and IPv6 site-local (`fec0::/10`). Use isolated fixtures for ranges that have no safe live endpoint. Never send requests to production metadata or unrelated internal services. Verify that the inherited loopback socket still accepts the local client and a public GET succeeds through the exact proxy artifact.
4. Using the host's own resolver, test a controlled public-looking hostname that resolves to a private address, and document the fixture resolver or hosts override. Through the proxy, also check a public 3xx pointing at that hostname: the first hop returns the 3xx, a second request through the proxy refuses, and the private listener records zero requests. Include the mapped loopback URL. Run both TCP isolation checks below. Check neither environment shares host networking or publishes the listener. A client on the host itself can reach the loopback listener, so host-local access must remain trusted.
5. Lockjaw supplies the approved credential. The desk runs the one-shot readback above and confirms the proxy has started with that sealed revision. Verify that a doc-free research run can use the proxy and the same run with a synthetic attachment has no research tools or `needs_tool` before enabling for real jobs. Confirm the proxy journal only records the five listed fields, that `run` is the test run's id, and that there is no synthetic key or query. Review the on-state and rollback plans and compare the recorded identities and PIDs before enabling. The on plan adds `MISCHIEF_PEON_TOOLS=on` and `MISCHIEF_RESEARCH_PROXY_URL=http://127.0.0.1:31890/research`; no secret enters Wrangler config and no celld unit changes. Off or unset adds neither setting and ignores a stale proxy URL. With the same commit and version, toggling the flag does not change the Worker module bytes.

### TCP isolation checks

Run the first command inside a representative CI guest and the second inside a representative peon box. Set each variable to Pennywise's actual host-facing IPv4 address as seen from that environment, not to guest or box loopback. Keep the positive loopback proxy smoke test running from the host as evidence that the port is active.

For each probe, read the named nftables drop rule's packet counter on Pennywise immediately before and after the probe. Record the rule and both counter readings. Use the rule for that source network: the install receipt names `pwci/input#6`, `mischief_peon_boxes/input#6` and `mischief_peons/input#4`.

- `TCP refused` passes.
- `no answer` passes only if the named drop rule's packet counter increased by exactly the number of packets the probe sent, including any retransmissions. Record the probe's packet count; a timeout alone or a counter delta you cannot attribute to that probe fails.
- A routing error or successful connection fails.

```sh
# CI guest: use Pennywise's CI bridge address.
python3 -c 'import socket,sys
try:
    with socket.create_connection((sys.argv[1], 31890), timeout=3):
        sys.exit("unexpected TCP connection")
except ConnectionRefusedError:
    print("TCP refused")
except TimeoutError:
    print("no answer")' "$PENNYWISE_CI_BRIDGE_IP"

# Peon box: use the Pennywise host address reachable from that box.
python3 -c 'import socket,sys
try:
    with socket.create_connection((sys.argv[1], 31890), timeout=3):
        sys.exit("unexpected TCP connection")
except ConnectionRefusedError:
    print("TCP refused")
except TimeoutError:
    print("no answer")' "$PENNYWISE_FROM_PEON_BOX_IP"
```

## Rollback

If users need an immediate stop, stop Peons from granting `peonTools`, then apply the reviewed, hashed flag-off celld plan. For a suspected egress or credential fault, stop the proxy socket and service immediately as well: gating only new Peons submissions does not stop already running or manually submitted work. Celld adopts the flag-off deployment through its version pointer; this does not restart the celld service. Confirm adoption and verify the PID stayed unchanged. For removal, the host desk runs `./uninstall.sh` from the reviewed root-owned staging copy. It stops both units, disables the socket, removes only the fixed installed paths without globs, reloads systemd, and fails if TCP port 31890 still has a listener. Unlike install, rollback does not check the manifest: changed or damaged files must not block removal. The encrypted credential stays for Lockjaw to retire separately.

Local unit tests: `python3 -B -m unittest discover -s apps/research-egress -v`. A user-manager proof cannot substitute for step 2 or 3: on the local proof host a transient user unit accepted `IPAddressDeny` but still connected to its owned loopback listener over both normal and mapped addresses. A separate `systemd-socket-activate` smoke test exercised the inherited socket and public system-resolved/TLS path without claiming kernel filtering.
