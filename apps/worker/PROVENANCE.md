# Worker provenance

`src/fleet-credential.ts` ports the detector patterns, entropy tests, and JSON-string traversal from [Rat King's send guard](https://github.com/joelhooks/rat-king/blob/4811ef834f21a1e206daf84f84f568991c62601f/packages/ratking-client/src/secret-guard.ts). Both repositories carry the same MIT license. Mischief scans the JSON request instead of outbound mail fields. It has no bypass for directory callers and never returns matched text.

`test/fixtures/research-submission.json` is a real Peons research submission, copied from `test/fixtures/research-submission.json` in [joelhooks/peons](https://github.com/joelhooks/peons) at commit `5b706e3`. Peons checks the same file against its compiler, so don't edit it here. When Peons changes what it submits, copy the file again from its main branch, run `pnpm exec oxfmt apps/worker/test/fixtures/research-submission.json` (this only changes whitespace), update the commit above, and run `apps/worker/test/peon-research.test.ts`.
