# Worker provenance

`src/fleet-credential.ts` ports the detector patterns, entropy tests, and JSON-string traversal from [Rat King's send guard](https://github.com/joelhooks/rat-king/blob/4811ef834f21a1e206daf84f84f568991c62601f/packages/ratking-client/src/secret-guard.ts). Both repositories carry the same MIT license. Mischief scans the JSON request instead of outbound mail fields. It has no bypass for directory callers and never returns matched text.

Mischief also differs in how it treats private-key markers, because it scans raw and nested JSON as well as decoded text. Naming a marker is allowed. A submission that names one is refused when:

- a BEGIN, a body and a matching END parse as a key, and the body doesn't read as words: the credential refusal;
- it has both a BEGIN and an END marker, and any part of it looks like encoded key text, before, between or after the markers;
- it has only BEGIN markers, or only END markers, and the 512 characters after a BEGIN or before an END look like encoded key text;
- it has more than 256 BEGIN markers, counting each scanned copy.

The last three say that markers stopped the scan. "Looks like encoded key text" means a run of 20 or more base64 characters that isn't made of words, or 48 characters of short mixed pieces once quotes, line numbers and escapes are dropped. Lowercase hex of 7 to 128 characters counts as a commit or digest. Between a private BEGIN and an END up to 512 characters later the test is stricter: runs of 16 count, and so does hex. Fragments shorter than that are accepted.

A few whole keys get through too. Of 4 million random 64-character keys cut into quoted 8-character pieces between matching markers, 43 were accepted, about 11 per million. `test/fleet-credential.test.ts` scans 200,000 fixed keys written that way and fails if more than 5 are accepted. The current scanner accepts 1.

The parser allows spaces between characters, so 64 letters of unpunctuated prose between matching markers also parse as a key. A parsed body is a key if it passes the stricter test, or if its letters and digits change kind, or break at a space, at least once every 3.5 characters on average. Otherwise it is prose, and the remaining checks still run. English averages more than four letters a word. A single lowercase or capitalized word counts as key text only from 32 letters, even between markers, so a word like "internationalization" passes. A given 20-character stretch of random base64 is all lowercase about once in 60 million. Unbroken capitals or digits still count from 20 between markers, because real keys do hold long runs of `A`.

`test/fixtures/research-submission.json` is a real Peons research submission, copied from `test/fixtures/research-submission.json` in [joelhooks/peons](https://github.com/joelhooks/peons) at commit `5b706e3`. Peons checks the same file against its compiler, so don't edit it here. When Peons changes what it submits, copy the file again from its main branch, run `pnpm exec oxfmt apps/worker/test/fixtures/research-submission.json` (this only changes whitespace), update the commit above, and run `apps/worker/test/peon-research.test.ts`.
