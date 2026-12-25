import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import {
  Cause,
  Clock,
  Duration,
  Effect,
  Fiber,
  Layer,
  Logger,
  Schedule,
  Schema,
} from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { TestClock } from "effect/testing";

import { MAX_FLEET_BODY_BYTES } from "../src/fleet-body.js";
import {
  credentialMatches,
  fleetCredentialRefusal,
  LOGGED_FULL_SCAN_LIMIT,
  LOGGED_NESTED_JSON_LIMIT,
  LOGGED_TEXT_LIMIT,
} from "../src/fleet-credential.js";
import { LONGEST_SCAN_DAYS } from "../src/listed-scan-window.js";
import { listedScan } from "../src/listed-scan.js";
import type { AskForHashes } from "../src/listed-scan.js";
import { LISTED_MATCHES, matchDigest, matchHasher } from "../src/match-hash.js";
import {
  afterFiller,
  behindNestedJson,
  madeUp,
  nestedKey,
  samples,
} from "./credential-samples.js";
import { fixtureBundle } from "./fixture-bundle.js";
import {
  anHourFromNow,
  bearer,
  postAs,
  postStored,
  prepare,
  start,
} from "./workerd.js";
import type { Workerd } from "./workerd.js";

const PREFIX = "Listed submission scan ";

const Line = Schema.fromJsonString(
  Schema.Struct({
    bytes: Schema.Int,
    capability: Schema.String,
    hashKey: Schema.optionalKey(Schema.String),
    matches: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          field: Schema.String,
          hash: Schema.optionalKey(Schema.String),
          kind: Schema.String,
          offset: Schema.optionalKey(Schema.Int),
        })
      )
    ),
    name: Schema.String,
    outcome: Schema.String,
    scanMsAtMost: Schema.optionalKey(Schema.Int),
    total: Schema.optionalKey(Schema.Int),
  })
);

const linesIn = (output: string) =>
  output
    .split("\n")
    .slice(0, -1)
    .filter((text) => text.includes(PREFIX))
    .map((text) =>
      Schema.decodeSync(Line, { onExcessProperty: "error" })(
        text.slice(text.indexOf(PREFIX) + PREFIX.length)
      )
    );

const submission = (body: string) => ({
  body,
  capability: "submitPlan",
  issuer: "did:web:example.desk.pi.ratking-fleet.invalid",
});

const capturing = (output: string[]) =>
  Logger.layer([
    Logger.make(({ message }) => {
      output.push(`${String(message)}\n`);
    }),
  ]);

const withoutTimes = (body: string) => body.replaceAll(/\d{13}/gu, "at");

const scanned = (
  scan: typeof credentialMatches,
  body: string,
  mode: string | undefined = "log",
  ask: AskForHashes = matchHasher()
) => {
  const output: string[] = [];

  return anHourFromNow.pipe(
    Effect.flatMap((until) =>
      listedScan(scan)(
        { MISCHIEF_LISTED_SCAN: mode, MISCHIEF_LISTED_SCAN_UNTIL: until },
        submission(body),
        ask
      )
    ),
    Effect.provide(capturing(output)),
    Effect.map(() => output.join(""))
  );
};

const recordingAsk = () => {
  const asked: (readonly string[])[] = [];
  const hasher = matchHasher();

  const ask: AskForHashes = (sent) => {
    asked.push(sent);

    return hasher(sent);
  };

  return { ask, asked };
};

const clockThatStopsForWork = () => {
  let now = 1000;
  let shown = now;
  const millis = () => shown;
  const nanos = () => BigInt(shown) * 1_000_000n;

  return {
    clock: {
      currentTimeMillis: Effect.sync(millis),
      currentTimeMillisUnsafe: millis,
      currentTimeNanos: Effect.sync(nanos),
      currentTimeNanosUnsafe: nanos,
      monotonicTimeNanos: Effect.sync(nanos),
      monotonicTimeNanosUnsafe: nanos,
      sleep: (duration: Duration.Duration) =>
        Effect.sync(() => {
          now += Duration.toMillis(duration);
          shown = now;
        }),
    } satisfies Clock.Clock,
    work: (ms: number) => {
      now += ms;
    },
  };
};

describe("the matches a scan collects", () => {
  it.each(samples)(
    "places a $kind in the decoded text",
    ({ at, brief, kind, secret }) => {
      const { matches, outcome, total } = credentialMatches(
        JSON.stringify({ docs: { notes: brief } }),
        LISTED_MATCHES
      );

      const found = matches.find((match) => match.kind === kind);

      expect(outcome).toBe("complete");
      expect(total).toBe(matches.length);
      expect(found?.field).toBe("doc");
      expect(found?.offset).toBe(brief.indexOf(at));
      expect(found?.text).toBe(kind === "key-markers" ? undefined : secret);
    }
  );

  it("names the kind of field and counts a value once, however the JSON repeats it", () => {
    const [plan, doc, event, other] = [21, 22, 23, 24].map(
      (seed) => `ghp_${madeUp(seed, 36)}`
    );

    const { matches, total } = credentialMatches(
      JSON.stringify({
        docs: { notes: doc },
        event: { data: [{ auth: event }] },
        note: other,
        plan: { goal: plan },
        token: madeUp(25, 32),
      }),
      LISTED_MATCHES
    );

    expect(total).toBe(5);
    expect(
      Object.fromEntries(matches.map(({ field, text }) => [field, text]))
    ).toEqual({
      body: madeUp(25, 32),
      brief: plan,
      doc,
      event,
      other,
    });
  });

  it("keeps at most the asked number and counts the rest", () => {
    const docs = Array.from(
      { length: 50 },
      (_, index) => `ghp_${madeUp(index + 1, 36)}`
    );

    const { matches, total } = credentialMatches(JSON.stringify({ docs }), 20);

    expect(matches).toHaveLength(20);
    expect(total).toBe(50);
  });
});

const wrapped = (length: number) =>
  JSON.stringify({ docs: "x".repeat(length) });

describe("the limits of the logged scan", () => {
  const tokens = [51, 52, 53].map((seed) => `ghp_${madeUp(seed, 36)}`);

  it("reads a long submission's first part as JSON text and nothing after it", () => {
    const [early, late, unread] = tokens;

    const body = JSON.stringify({
      docs: [
        early,
        afterFiller(LOGGED_FULL_SCAN_LIMIT, String(late)),
        afterFiller(LOGGED_TEXT_LIMIT, String(unread)),
      ],
    });

    expect(credentialMatches(body, LISTED_MATCHES)).toEqual({
      matches: [early, late].map((text) => ({
        field: "body",
        kind: "github-token",
        offset: body.indexOf(String(text)),
        text,
      })),
      outcome: "text-limit",
      total: 2,
    });
  });

  it("scans a submission in full up to the limit", () => {
    const room = LOGGED_FULL_SCAN_LIMIT - wrapped(0).length;

    expect(credentialMatches(wrapped(room), 1).outcome).toBe("complete");
    expect(credentialMatches(wrapped(room + 1), 1).outcome).toBe("text-limit");
  });

  it("stops only the nested JSON step when its budget runs out", () => {
    const [before, beside, after] = tokens;

    const { matches, outcome } = credentialMatches(
      JSON.stringify({
        docs: [
          before,
          `${String(beside)} ${behindNestedJson(nestedKey(54))}`,
          after,
        ],
      }),
      LISTED_MATCHES
    );

    expect(outcome).toBe("nested-json-limit");
    expect(new Set(matches.map(({ text }) => text))).toEqual(new Set(tokens));
  });

  it("says so when it stops reading key markers", () => {
    const [token] = tokens;

    const { matches, outcome } = credentialMatches(
      JSON.stringify({
        docs: `${`${"-".repeat(5)}BEGIN CERTIFICATE${"-".repeat(5)} `.repeat(300)}${String(token)}`,
      }),
      LISTED_MATCHES
    );

    expect(outcome).toBe("key-marker-limit");
    expect(matches.map(({ kind }) => kind)).toEqual([
      "key-markers",
      "github-token",
    ]);
  });

  it("parses each JSON document in a text once, so a deep one is still read whole", () => {
    let deep = `[${nestedKey(55)}, "${"plain words ".repeat(1000)}"]`;

    for (let depth = 0; depth < 60; depth += 1) {
      deep = `{"child": ${deep}}`;
    }

    expect(deep.length * 60).toBeGreaterThan(LOGGED_NESTED_JSON_LIMIT);
    expect(
      credentialMatches(
        JSON.stringify({ docs: `${deep} then ${nestedKey(56)}` }),
        LISTED_MATCHES
      )
    ).toMatchObject({
      matches: [{ text: madeUp(55, 32) }, { text: madeUp(56, 32) }],
      outcome: "complete",
      total: 2,
    });
  });
});

const AROUND_A_KEY = {
  "a brace in a string beside it": ['{"{": 1, "a": ', "}"],
  "a brace in a string that hides where it starts": ['{"a": "{"}": ', "}"],
  "a later value under its name": ['{"a": ', ', "a": 1}'],
  "an array": ["[", ", 1]"],
  "an earlier value under its name": ['{"a": 1, "a": ', "}"],
  "an object": ['{ "a": ', "}"],
  "an unfinished object before it": ['{"a": {"b": 1, ', ""],
} as const;

const wrappings = Object.values(AROUND_A_KEY);

const holdsSecret = (
  { matches, outcome }: ReturnType<typeof credentialMatches>,
  secret: string
) => outcome !== "complete" || matches.some(({ text }) => text === secret);

describe("a scan the log calls complete", () => {
  const seed = Schema.Int.check(
    Schema.isBetween({ maximum: 1_000_000, minimum: 1 })
  );

  it.prop(
    "found the private JWK, whatever JSON is around it",
    {
      layers: Schema.Array(
        Schema.Int.check(
          Schema.isBetween({ maximum: wrappings.length - 1, minimum: 0 })
        )
      ).check(Schema.isMaxLength(12)),
      seed,
    },
    ({ layers, seed: chosen }) => {
      let text = nestedKey(chosen);

      for (const layer of layers) {
        const [before = "", after = ""] = wrappings[layer] ?? [];
        text = `${before}${text}${after}`;
      }

      const body = JSON.stringify({ docs: { notes: text } });

      expect(fleetCredentialRefusal(body)).toContain("carries a credential");
      expect(
        holdsSecret(
          credentialMatches(body, LISTED_MATCHES),
          madeUp(chosen, 32)
        ),
        text
      ).toBe(true);
    }
  );

  it.prop(
    "found the private JWK that starts inside another object's string",
    {
      empties: Schema.Int.check(Schema.isBetween({ maximum: 3, minimum: 0 })),
      seed,
    },
    ({ empties, seed: chosen }) => {
      const beside = "{}, ".repeat(empties);
      const text = `{"e": [${beside}0], "a": "{"}": 0, ${nestedKey(chosen).slice(1)}`;
      const body = JSON.stringify({ docs: { notes: text } });

      expect(fleetCredentialRefusal(body)).toContain("carries a credential");
      expect(
        holdsSecret(credentialMatches(body, LISTED_MATCHES), madeUp(chosen, 32))
      ).toBe(true);
    }
  );

  it.prop(
    "found the PEM key, however many markers come before it",
    {
      markers: Schema.Int.check(Schema.isBetween({ maximum: 400, minimum: 0 })),
    },
    ({ markers }) => {
      expect(
        holdsSecret(
          credentialMatches(
            JSON.stringify({
              docs: {
                notes: `${`${"-".repeat(5)}BEGIN CERTIFICATE${"-".repeat(5)}\n`.repeat(markers)}${samples[2].brief}`,
              },
            }),
            LISTED_MATCHES
          ),
          samples[2].secret
        )
      ).toBe(true);
    }
  );
});

const matching = JSON.stringify({ docs: { notes: samples[5].brief } });

const windowed = () => {
  const seen = { output: new Array<string>(), scans: 0 };

  const scan = listedScan((body, listed) => {
    seen.scans += 1;

    return credentialMatches(body, listed);
  });

  const submitAt = (now: number, until: string | undefined, mode = "log") =>
    Effect.gen(function* submitOnce() {
      yield* TestClock.setTime(now);

      const fiber = yield* scan(
        { MISCHIEF_LISTED_SCAN: mode, MISCHIEF_LISTED_SCAN_UNTIL: until },
        submission('{"docs":{}}'),
        matchHasher()
      ).pipe(Effect.provide(capturing(seen.output)), Effect.forkChild);

      yield* TestClock.adjust("10 millis");
      yield* Fiber.join(fiber);
    });

  return { seen, submitAt };
};

describe("the listed scan", () => {
  it.live.each(["off", undefined, "", "refuse"])(
    "never calls the scanner when the setting is %s",
    (mode) =>
      Effect.gen(function* off() {
        let calls = 0;

        const spy: typeof credentialMatches = (body, listed) => {
          calls += 1;

          return credentialMatches(body, listed);
        };

        const silent = yield* listedScan(spy)(
          {
            MISCHIEF_LISTED_SCAN: mode,
            MISCHIEF_LISTED_SCAN_UNTIL: yield* anHourFromNow,
          },
          submission(matching),
          matchHasher()
        ).pipe(Effect.andThen(Effect.sync(() => calls)));

        expect(silent).toBe(0);
        yield* scanned(spy, matching);
        expect(calls).toBe(1);
      })
  );

  const END = "2027-01-09T04:00:00Z";

  const ENDED = `The listed scan window ended at ${END}\n`;

  it.effect("stops at its end time and says so once per Worker start", () =>
    Effect.gen(function* stops() {
      const end = Date.parse(END);
      const { seen, submitAt } = windowed();

      yield* submitAt(end - 1, END);
      expect(seen.scans).toBe(1);
      expect(seen.output.splice(0)).toEqual([expect.stringContaining(PREFIX)]);

      yield* submitAt(end, END);
      expect(seen.output.splice(0)).toEqual([ENDED]);
      yield* submitAt(end + 1, END);
      yield* submitAt(end + 86_400_000, END);
      expect(seen).toEqual({ output: [], scans: 1 });

      const restarted = windowed();
      yield* restarted.submitAt(end + 86_400_000, END);
      expect(restarted.seen).toEqual({ output: [ENDED], scans: 0 });
    })
  );

  it.effect("is off without a word when its end time is unusable", () =>
    Effect.gen(function* unusable() {
      const now = Date.parse(END) - LONGEST_SCAN_DAYS * 86_400_000;
      const { seen, submitAt } = windowed();

      for (const until of [
        undefined,
        "",
        "soon",
        "2027-01-09",
        "2027-01-09T04:00:00",
        "2027-01-09T04:00:00+02:00",
        "2027-02-30T04:00:00Z",
        "9999-12-31T00:00:00Z",
      ]) {
        yield* submitAt(now, until);
      }

      yield* submitAt(now - 1, END);
      expect(seen).toEqual({ output: [], scans: 0 });
      yield* submitAt(now, END);
      expect(seen.scans).toBe(1);
    })
  );

  it.effect("ignores a leftover end time when it is off", () =>
    Effect.gen(function* leftover() {
      const { seen, submitAt } = windowed();

      for (const now of [Date.parse(END) - 1, Date.parse(END)]) {
        yield* submitAt(now, END, "off");
      }

      expect(seen).toEqual({ output: [], scans: 0 });
    })
  );

  it.live("logs a scanner that throws, without its error", () =>
    Effect.gen(function* throwing() {
      const output = yield* scanned(() => {
        throw new Error(`could not read ${samples[5].secret}`);
      }, matching);

      expect(linesIn(output)).toMatchObject([
        { matches: [], outcome: "failed", total: 0 },
      ]);
      expect(output).not.toContain("could not read");
    })
  );

  it.live.each([
    {
      outcome: "text-limit",
      rest: afterFiller(LOGGED_TEXT_LIMIT, ""),
    },
    {
      outcome: "nested-json-limit",
      rest: behindNestedJson(nestedKey(61)),
    },
  ])(
    "writes one line saying it hit the $outcome, with what it had found",
    ({ outcome, rest }) =>
      Effect.gen(function* limited() {
        const token = `ghp_${madeUp(62, 36)}`;

        const output = yield* scanned(
          credentialMatches,
          JSON.stringify({ docs: { notes: `${token} ${rest}` } })
        );

        const lines = linesIn(output);

        expect(lines).toMatchObject([
          { matches: [{ kind: "github-token" }], outcome, total: 1 },
        ]);
        expect(lines[0]?.matches?.[0]?.hash).toMatch(/^[0-9a-f]{8}$/u);

        for (const hidden of [
          token,
          madeUp(61, 32),
          "plain words",
          "kty",
          "notes",
        ]) {
          expect(output).not.toContain(hidden);
        }
      })
  );

  it.effect("includes the scan on a clock that stops during work", () =>
    Effect.gen(function* timed() {
      const { clock, work } = clockThatStopsForWork();

      const output = yield* scanned((body, listed) => {
        work(50);

        return credentialMatches(body, listed);
      }, '{"docs":{}}').pipe(Effect.provideService(Clock.Clock, clock));

      expect(linesIn(output)[0]?.scanMsAtMost).toBe(51);
    })
  );

  it.live("counts a clean submission without asking for hashes", () =>
    Effect.gen(function* clean() {
      const { ask, asked } = recordingAsk();

      const [line] = linesIn(
        yield* scanned(credentialMatches, '{"docs":{}}', "log", ask)
      );

      expect(line).toEqual({
        bytes: 11,
        capability: "submitPlan",
        name: "example/desk",
        outcome: "complete",
        scanMsAtMost: line?.scanMsAtMost,
        total: 0,
      });
      expect(line?.scanMsAtMost).toBeGreaterThanOrEqual(0);
      expect(asked).toEqual([]);
    })
  );
});

describe("the hashes on the line", () => {
  const body = JSON.stringify({ docs: samples.map(({ brief }) => brief) });

  const digests = Effect.all(
    samples.map(({ kind, secret }) => matchDigest(kind, secret))
  );

  it.live("hold per text, and key markers have none", () =>
    Effect.gen(function* hashed() {
      const { ask, asked } = recordingAsk();

      const [first] = linesIn(
        yield* scanned(credentialMatches, body, "log", ask)
      );

      const [second] = linesIn(
        yield* scanned(
          credentialMatches,
          JSON.stringify({
            docs: samples.map(({ brief }) => `Again: ${brief}`),
          }),
          "log",
          ask
        )
      );

      const hashOf = (line: typeof first) =>
        Object.fromEntries(
          line?.matches?.map(({ hash, kind }) => [kind, hash]) ?? []
        );

      expect(first?.hashKey).toMatch(/^[0-9a-f]{8}$/u);
      expect(second?.hashKey).toBe(first?.hashKey);
      expect(hashOf(second)).toEqual(hashOf(first));
      expect(hashOf(first)["key-markers"]).toBeUndefined();
      expect(Object.values(hashOf(first)).filter(Boolean)).toHaveLength(
        samples.length - 1
      );
      expect(
        asked.flat().every((digest) => /^[0-9a-f]{64}$/u.test(digest))
      ).toBe(true);
    })
  );

  it.live("never show the plain digest, whatever the Postbox does", () =>
    Effect.gen(function* plain() {
      const secrets = yield* digests;

      const outcomes: readonly AskForHashes[] = [
        matchHasher(),
        (sent) => Effect.die(new Error(`could not hash ${sent.join(" ")}`)),
        (sent) => Effect.fail(new Cause.UnknownError(sent, sent.join(" "))),
        (sent) => Effect.succeed({ ok: false, reason: sent.join(" ") }),
      ];

      for (const [index, ask] of outcomes.entries()) {
        const output = yield* scanned(credentialMatches, body, "log", ask);

        expect(linesIn(output)).toHaveLength(1);
        expect(linesIn(output)[0]?.hashKey === undefined).toBe(index > 0);

        for (const digest of secrets) {
          expect(output).not.toContain(digest.slice(0, 8));
        }
      }
    })
  );

  it.live("are left out when the Postbox is silent for 2 seconds", () =>
    Effect.gen(function* silent() {
      const started = performance.now();

      const [line] = linesIn(
        yield* scanned(credentialMatches, matching, "log", () => Effect.never)
      );

      expect(line).toMatchObject({ outcome: "complete", total: 1 });
      expect(line?.hashKey).toBeUndefined();
      expect(line?.scanMsAtMost).toBeLessThan(1500);
      expect(performance.now() - started).toBeLessThan(4000);
    })
  );

  it.live("aren't asked for when only key markers matched", () =>
    Effect.gen(function* markers() {
      const marked = samples.find(({ kind }) => kind === "key-markers");
      const { ask, asked } = recordingAsk();

      const output = yield* scanned(
        credentialMatches,
        JSON.stringify({ docs: { notes: marked?.brief } }),
        "log",
        ask
      );

      expect(asked).toEqual([]);

      expect(linesIn(output)).toMatchObject([
        { matches: [{ kind: "key-markers" }], total: 1 },
      ]);
    })
  );
});

const plan = {
  defaults: { agent: {} },
  envelope: {
    maxAgents: 1,
    maxDepth: 3,
    maxSteps: 10,
    maxThinking: "low",
    models: ["sol"],
    names: [],
    thresholds: { judge: 0.8 },
  },
  goal: "Wait for an owner answer",
  id: "listed-question",
  machine: {
    id: "listed-question",
    initial: "question",
    states: {
      done: { type: "final" },
      question: {
        meta: { step: { kind: "ask-joel", question: "Finish the plan?" } },
        on: { no: { target: "done" }, yes: { target: "done" } },
      },
    },
  },
};

const services = Layer.merge(NodeServices.layer, FetchHttpClient.layer);

const host = (
  listedScanMode: string,
  bundle?: string,
  listedScanUntil?: string
) =>
  Effect.gen(function* listedHost() {
    const logs: string[] = [];

    const world = yield* prepare(30_000, [], undefined, {
      bundle,
      listedScan: listedScanMode,
      listedScanUntil,
    });

    yield* start(world, logs);

    return { output: () => logs.join(""), world };
  });

const sendText = (world: Workerd, capability: string, text: string) =>
  bearer(world.driver, capability).pipe(
    Effect.flatMap((authorization) =>
      HttpClientRequest.post(
        `http://127.0.0.1:${world.port}/${capability}`
      ).pipe(
        HttpClientRequest.setHeader("authorization", authorization),
        HttpClientRequest.bodyText(text, "application/json"),
        HttpClient.execute
      )
    ),
    Effect.flatMap((response) =>
      response.text.pipe(
        Effect.map((body) => ({ body, status: response.status }))
      )
    )
  );

const settledLines = (output: () => string, count: number) =>
  Effect.sync(() => linesIn(output())).pipe(
    Effect.repeat({
      schedule: Schedule.spaced("10 millis"),
      while: (lines) => lines.length < count,
    }),
    Effect.timeout("10 seconds")
  );

it.live(
  "a listed caller's submission reaches the plan object unchanged and leaves one line with none of its text",
  () =>
    Effect.gen(function* logged() {
      const log = yield* host("log");
      const labels = new Set<string | undefined>();

      for (const [index, { brief, kind, secret }] of samples.entries()) {
        const runId = `listed-${index}`;
        const docs = { [`private-doc-name-${index}`]: brief };

        const stored = yield* postStored(log.world, "submitPlan", {
          docs,
          plan,
          runId,
        });

        expect(stored.status, kind).toBe(200);
        expect(
          (yield* postStored(log.world, "inspectRun", { runId })).body
        ).toMatchObject({ docs });

        const lines = yield* settledLines(log.output, index + 1);

        expect(lines).toHaveLength(index + 1);
        expect(lines[index]).toMatchObject({
          capability: "submitPlan",
          outcome: "complete",
        });
        expect(lines[index]?.matches).toContainEqual(
          expect.objectContaining({ field: "doc", kind })
        );

        if (kind !== "key-markers") {
          labels.add(lines[index]?.hashKey);
        }

        for (const hidden of [
          yield* matchDigest(kind, secret),
          secret,
          secret.slice(4, 16),
          brief,
          "Please review",
          "private-doc-name",
        ]) {
          expect(log.output(), kind).not.toContain(hidden);
        }
      }

      expect([...labels]).toEqual([expect.stringMatching(/^[0-9a-f]{8}$/u)]);
    }).pipe(Effect.scoped, Effect.provide(services)),
  60_000
);

it.live(
  "every submission gets the same answer with the scan off and on, and only log writes lines",
  () =>
    Effect.gen(function* compared() {
      const off = yield* host("off");
      const log = yield* host("log");
      const secret = samples[5].brief;

      const requests = [
        ["submitPlan", { docs: { a: secret }, plan, runId: "same" }, true],
        [
          "reviseRun",
          { dryRun: true, plan: { ...plan, goal: secret }, runId: "same" },
          true,
        ],
        [
          "createSchedule",
          {
            docs: { a: secret },
            every: "1 day",
            maxWakes: 1,
            plan,
            scheduleId: "same",
          },
          true,
        ],
        ["submitPlan", { docs: { a: secret }, plan }, true],
        ["submitPlan", { docs: { a: "clean" }, plan, runId: "clean" }, true],
        ["inspectRun", { note: secret, runId: "same" }, false],
        ["abortRun", { reason: secret, runId: "same" }, false],
        [
          "submitPlan",
          {
            docs: { a: "x".repeat(MAX_FLEET_BODY_BYTES + 100_000) },
            plan,
            runId: "large",
          },
          false,
        ],
        ["submitPlan", '{"runId": "broken"', true],
      ] as const;

      let expected = 0;

      for (const [capability, payload, scans] of requests) {
        const text = Schema.is(Schema.String)(payload)
          ? payload
          : JSON.stringify(payload);

        const without = yield* sendText(off.world, capability, text);
        const withLog = yield* sendText(log.world, capability, text);

        expect(withLog.status, text.slice(0, 80)).toBe(without.status);
        expect(withoutTimes(withLog.body)).toBe(withoutTimes(without.body));

        expected += scans ? 1 : 0;
        expect(yield* settledLines(log.output, expected)).toHaveLength(
          expected
        );
      }

      expect(
        linesIn(log.output()).map(({ capability, outcome, total }) => [
          capability,
          outcome,
          total,
        ])
      ).toEqual([
        ["submitPlan", "complete", 1],
        ["reviseRun", "complete", 1],
        ["createSchedule", "complete", 1],
        ["submitPlan", "complete", 1],
        ["submitPlan", "complete", 0],
        ["submitPlan", "not-json", 0],
      ]);
      expect(linesIn(off.output())).toEqual([]);
      expect(log.output()).not.toContain(samples[5].secret);
    }).pipe(Effect.scoped, Effect.provide(services)),
  60_000
);

it.live(
  "a Worker past its end time stops scanning and says so once",
  () =>
    Effect.gen(function* pastEnd() {
      const until = "2026-01-01T00:00:00.000Z";
      const { output, world } = yield* host("log", undefined, until);

      for (const runId of ["one", "two", "three"]) {
        expect(
          (yield* postStored(world, "submitPlan", {
            docs: { a: samples[5].brief },
            plan,
            runId,
          })).status
        ).toBe(200);
      }

      yield* Effect.sync(output).pipe(
        Effect.repeat({
          schedule: Schedule.spaced("10 millis"),
          while: (text) => !text.includes("window ended"),
        }),
        Effect.timeout("10 seconds")
      );
      yield* Effect.sleep("200 millis");
      expect(
        output()
          .split("\n")
          .filter((line) => line.includes("isted scan"))
      ).toEqual([
        expect.stringContaining(`The listed scan window ended at ${until}`),
      ]);
      expect(linesIn(output())).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(services)),
  60_000
);

it.live(
  "a scanner that throws changes nothing for the caller",
  () =>
    Effect.gen(function* broken() {
      const { output, world } = yield* host(
        "log",
        yield* fixtureBundle("listed-throw-worker.ts")
      );

      const docs = { notes: samples[5].brief };

      const stored = yield* postStored(world, "submitPlan", {
        docs,
        plan,
        runId: "broken-scan",
      });

      expect(stored).toMatchObject({ body: { docs }, status: 200 });
      expect(yield* settledLines(output, 1)).toMatchObject([
        { outcome: "failed", total: 0 },
      ]);
      expect(output()).not.toContain("the scanner broke");
      expect(output()).not.toContain(samples[5].secret);
    }).pipe(Effect.scoped, Effect.provide(services)),
  60_000
);

it.live(
  "the line goes out without hashes when the Postbox throws or hangs",
  () =>
    Effect.gen(function* unanswered() {
      const { output, world } = yield* host(
        "log",
        yield* fixtureBundle("match-hash-worker.ts")
      );

      for (const [index, mode] of ["throws", "hangs", "works"].entries()) {
        yield* postAs(world, `test/${mode}`, [], "");

        const stored = yield* postStored(world, "submitPlan", {
          docs: { notes: samples[5].brief },
          plan,
          runId: mode,
        });

        expect(stored.status).toBe(200);

        const lines = yield* settledLines(output, index + 1);

        expect(lines[index]).toMatchObject({ outcome: "complete", total: 1 });
        expect(lines[index]?.hashKey !== undefined).toBe(mode === "works");
      }
    }).pipe(Effect.scoped, Effect.provide(services)),
  60_000
);

it.live(
  "no signed route reaches the Postbox hash method",
  () =>
    Effect.gen(function* unreachable() {
      const { world } = yield* host("log");

      const digests = [yield* matchDigest("github-token", samples[5].secret)];

      const missing = yield* sendText(world, "noSuchThing", "[]");

      for (const route of [
        "matchHashes",
        "hashMatches",
        "postbox/matchHashes",
        "Postbox/matchHashes",
        "mischief/worker/matchHashes",
      ]) {
        const answer = yield* sendText(world, route, JSON.stringify(digests));

        expect(answer.status, route).toBe(missing.status);
        expect(answer.status, route).toBeGreaterThanOrEqual(400);
        expect(answer.body, route).not.toContain("hashKey");
        expect(answer.body, route).not.toContain(digests[0]);
      }
    }).pipe(Effect.scoped, Effect.provide(services)),
  60_000
);
