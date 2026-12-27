# Read a peon bundle

`readPeonBundle` returns the fixed `/home/peon/packet.bundle` from a peon box as base64 bytes, its byte size, and a SHA-256 digest.

The caller must own the peon and have an explicit `readPeonBundle` entry in `mischief.peonCapabilities` (and the derived `MISCHIEF_PEON_GRANTS`). It is read-only and never wakes or changes the box lifecycle. Running boxes are refused. Idle, suspended, and hibernated boxes are eligible; hibernated boxes use their existing snapshot and are not resumed.

The box service opens the pinned home directory and file with no-follow descriptor-relative flags, requires a regular file, rejects files over 5 MiB, reads the bytes, and compares file metadata before and after the read. Missing, symlinked, unsafe, special, oversized, or changing files are refused.

Signed links retry transient link loss with the same operation identity. A 404 is a clear old-box-service refusal; restart the box service with the matching Mischief release before retrying. The response is bounded by the 5 MiB bundle limit plus JSON/base64 transport overhead.

Example caller configuration:

```json
{
  "id": "did:web:example.invalid#atproto",
  "mischief": {
    "peonCapabilities": ["readPeonBundle"]
  }
}
```
