import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { fullPeonTemplate } from "@mischief/core";
import { Effect, FileSystem, Ref, Schema, Stream } from "effect";

import { promptPi } from "../src/box/pi.js";
import { Runner } from "../src/runner.js";
import type { Command } from "../src/runner.js";
import { piOutput, request } from "./fixtures.js";

const FIRST_LINE = "Message:\n";

const LEADS = ["", " ", "\n\n", "\t", "\r\n", "\u00A0", "\u2028", "\uFEFF"];

const MARKS = ["/", "/skill:", "!", "#", String.fromCodePoint(64), "--", ""];

it.effect.prop(
  "every box prompt reaches Pi over stdin, unchanged under one fixed first line, so no text starts with a command",
  {
    lead: Schema.Literals(LEADS),
    mark: Schema.Literals(MARKS),
    model: Schema.Literals(["claude-opus-5-6", "gpt-6.2-sol"]),
    rest: Schema.String,
  },
  ({ lead, mark, model, rest }) =>
    Effect.gen(function* boxPrompt() {
      const fs = yield* FileSystem.FileSystem;
      const calls = yield* Ref.make<readonly Command[]>([]);

      const runner = Runner.of({
        run: (command) =>
          Ref.update(calls, (previous) => [...previous, command]).pipe(
            Effect.andThen(
              command.consumeStdout?.(
                Stream.make(new TextEncoder().encode(piOutput))
              ) ?? Effect.void
            ),
            Effect.as({ exit: 0, stdout: "" }),
            Effect.orDie
          ),
      });

      const directory = yield* fs.makeTempDirectoryScoped({
        directory: process.cwd(),
        prefix: ".box-prompt-test-",
      });

      const text = `${lead}${mark}invented-word ${rest}`;

      yield* promptPi(
        "box",
        { ...fullPeonTemplate, model, workspace: request.workspace },
        text,
        0,
        0,
        directory
      ).pipe(Effect.provideService(Runner, runner));

      const [call] = yield* Ref.get(calls);
      expect(call?.input).toBe(`${FIRST_LINE}${text}`);
      expect(call?.args.join(" ")).not.toContain("invented-word");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);
