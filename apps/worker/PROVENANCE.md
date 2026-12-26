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

Callers in `MISCHIEF_CALLERS` are never refused by this scanner. With `MISCHIEF_LISTED_SCAN=log`, `src/listed-scan.ts` runs the same detectors over their `submitPlan`, `createSchedule` and `reviseRun` bodies once the response is ready. The scan stops by itself at `MISCHIEF_LISTED_SCAN_UNTIL`; if the Worker finds that time missing, unreadable or more than 21 days away, it doesn't scan. The default, `off`, never calls the scanner. Each of those submissions leaves one log line and is otherwise handled as before. These two are made up; the second is a clean submission:

```text
Listed submission scan {"name":"example/desk","capability":"submitPlan","bytes":18211,"outcome":"complete","scanMsAtMost":3,"total":1,"hashKey":"5be0c1d2","matches":[{"kind":"github-token","field":"doc","offset":4102,"hash":"9f31a07c"}]}
Listed submission scan {"name":"example/desk","capability":"submitPlan","bytes":9120,"outcome":"complete","scanMsAtMost":2,"total":0}
```

- `outcome` is one of:
  - `complete`: everything was scanned. Nothing the refusing scan would find is missing from the count.
  - `text-limit`: the submission is over 131,072 characters. Only the first 262,144 characters of its JSON text were scanned, so every match has the field `body`. Its decoded strings were not scanned: a whole private key may show as `key-markers`, and a key inside JSON inside a doc may be missed. A value cut at the end may be missed or get a different hash.
  - `nested-json-limit`: some JSON inside a doc or another string was not searched for private JWKs. Either the search used up its budget of 262,144 characters of JSON for the submission, or the JSON nests more than 128 levels deep. Everything else was scanned.
  - `key-marker-limit`: the submission has more than 256 BEGIN markers, counting each scanned copy. The scan stopped reading key markers there and logged `key-markers`, so a whole private key may be missed. Every other detector ran. If the nested JSON limit was hit too, the line names whichever came last.
  - `not-json` or `failed` (the scanner threw).
- `total` counts every match; `matches` holds the first 20. The scanner reads each different decoded string once, and a value counts once for each place it appears there. If the same string appears twice, such as two docs with identical text, a key in it still counts once. The scanner also reads the JSON text itself, and a match it has already seen there doesn't count again. Two detectors can match the same text, and both count.
- `kind` is the detector. `key-markers` means private-key markers near text that could be a key.
- `field` is `brief` (the plan), `doc`, `event`, `other`, or `body` for a match that only shows in the JSON text, such as a secret whose label is its key name.
- `offset` counts characters from the start of the decoded string, or of the JSON text for `body`. A JWK written as a JSON object has none.
- `hash` tells one repeated test constant from many different secrets. Under one `hashKey`, the same kind and text always give the same hash. Hashes with different `hashKey` values can't be compared. Key markers have no hash, because no single text matched.
- `scanMsAtMost` is an upper bound. On celld and workerd the clock stands still while code runs, so the scan reads it again after a 1 ms timer. The figure includes that timer and any other work the Worker did in between.

The limits keep a slow scan from holding up other callers, because production runs one Worker copy on one CPU. The logged scan also parses each JSON document inside a string once and skips the objects within it. It first checks that the parsed value has as many objects as the text shows. If not, it searches the inner objects one by one, within the same budget. The counts differ when an object starts inside a string, or when two values share a name and parsing drops the first. The scan that refuses directory callers has neither these limits nor that skip: it reads the whole submission, and refuses one it can't finish.

The line never holds text from the submission, a doc name, a key name or an error message.

The hash is keyed because a plain hash of a weak password could be guessed from the log. Worker copies live for seconds on celld, so the Postbox object holds the one key, in memory only (`src/match-hash.ts`). It makes a non-extractable HMAC-SHA256 key on first use, plus a random label, `hashKey`, which says nothing about the key. The Worker sends it a SHA-256 of each kind and text, never the text, and those digests are never logged. The hash is the first 8 hex characters of the HMAC. A restart or a deploy makes a new key and a new label.

The Postbox method takes at most 20 digests and touches no storage, network, mail or alarm. No route reaches it. If it fails or takes over 2 seconds, the line goes out without `hashKey` and `hash`.

`test/fixtures/research-submission.json` is a real Peons research submission, copied from `test/fixtures/research-submission.json` in [joelhooks/peons](https://github.com/joelhooks/peons) at commit `5b706e3`. Peons checks the same file against its compiler, so don't edit it here. When Peons changes what it submits, copy the file again from its main branch, run `pnpm exec oxfmt apps/worker/test/fixtures/research-submission.json` (this only changes whitespace), update the commit above, and run `apps/worker/test/peon-research.test.ts`.
