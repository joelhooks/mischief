# Read a peon bundle

`readPeonBundle` returns the fixed `/home/peon/packet.bundle` from a peon box as base64 bytes, its byte size, and a SHA-256 digest.

The caller must own the peon and have an explicit `readPeonBundle` entry in `mischief.peonCapabilities` (and the derived `MISCHIEF_PEON_GRANTS`). It is read-only and never wakes or changes the box lifecycle. Running boxes are refused. Only idle and suspended boxes are eligible. Hibernated boxes are refused because reading one would unpack the full home; resume it first.

`readPeonBundle` assumes the box volume uses `nodev` to prevent a device file from stalling the open and `noatime` to avoid writing an access timestamp on read.

The box service opens the pinned home directory and file with no-follow descriptor-relative flags, requires a regular file with exactly one link, rejects files over 5 MiB, reads the bytes, and compares file metadata before and after the read. Missing, symlinked, unsafe, special, oversized, or changing files are refused.

Signed links retry transient link loss with the same operation identity. `BundleMissing` means the file is absent; `BundleBoxMissing` means the manager has no such box. Only an unrecognized 404 calls for restarting the box service and signed ingress with the matching Mischief release. `BundleTooLarge` includes the actual byte count in `bundleSize`. The response is bounded by the 5 MiB bundle limit plus JSON/base64 transport overhead.

Example caller configuration:

```json
{
  "id": "did:web:example.invalid#atproto",
  "mischief": {
    "peonCapabilities": ["readPeonBundle"]
  }
}
```
