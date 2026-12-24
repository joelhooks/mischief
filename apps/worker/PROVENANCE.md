# Worker provenance

`src/fleet-credential.ts` ports the detector patterns, entropy tests, and JSON-string traversal from [Rat King's send guard](https://github.com/joelhooks/rat-king/blob/4811ef834f21a1e206daf84f84f568991c62601f/packages/ratking-client/src/secret-guard.ts). Both repositories carry the same MIT license. Mischief scans the JSON request instead of outbound mail fields. It has no bypass for directory callers and never returns matched text.

Mischief also differs in how it treats private-key markers, because it scans raw and nested JSON as well as decoded text. Naming a marker is allowed. A submission that names one is refused when:

- a BEGIN, a body and a matching END parse as a key: the credential refusal;
- it has both a BEGIN and an END marker, and any part of it looks like encoded key text, before, between or after the markers;
- it has only BEGIN markers, or only END markers, and the 512 characters after a BEGIN or before an END look like encoded key text;
- it has more than 256 BEGIN markers, counting each scanned copy.

The last three say that markers stopped the scan. "Looks like encoded key text" means a run of 20 or more base64 characters that isn't made of words, or 48 characters of short mixed pieces once quotes, line numbers and escapes are dropped. Lowercase hex of 7 to 128 characters counts as a commit or digest. Between a private BEGIN and an END up to 512 characters later the test is stricter: runs of 16 count, and so does hex. Fragments shorter than that are accepted.

`test/fixtures/research-submission.json` is a real Peons research submission, copied from `test/fixtures/research-submission.json` in [joelhooks/peons](https://github.com/joelhooks/peons) at commit `5b706e3`. Peons checks the same file against its compiler, so don't edit it here. When Peons changes what it submits, copy the file again from its main branch, run `pnpm exec oxfmt apps/worker/test/fixtures/research-submission.json` (this only changes whitespace), update the commit above, and run `apps/worker/test/peon-research.test.ts`.
