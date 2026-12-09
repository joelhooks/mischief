// @effect-diagnostics asyncFunction:off -- WebCrypto and detached acknowledgments use Promise boundaries.
import { base64url } from "@rat-king/mailbox-client/auth";
import { Effect, Schema } from "effect";

import type { FleetLookupResult } from "./fleet-lookup-cache.js";

export const LookupCorrelationId = Schema.String.check(
  Schema.isPattern(/^[a-f0-9-]{36}$/u)
);

export const LookupTokenDigest = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/u)
);

export const LookupIssuerCommit = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{40}$/u)
);

export const LookupArmSchema = Schema.Struct({
  correlationId: LookupCorrelationId,
  expiresAt: Schema.Int,
  issuerCommit: LookupIssuerCommit,
  serviceDid: Schema.String,
});

const LookupKindSchema = Schema.Literals(["freshProbe", "fixedFixture"]);

const CompletedLookupSchema = Schema.Struct({
  cached: Schema.Boolean,
  candidateDid: Schema.String,
  correlationId: LookupCorrelationId,
  kind: LookupKindSchema,
  t0: Schema.NullOr(Schema.Int),
  t1: Schema.NullOr(Schema.Int),
  upstreamStatus: Schema.NullOr(Schema.Int),
  upstreamTag: Schema.NullOr(Schema.String),
});

export type LookupArm = typeof LookupArmSchema.Type;

type LookupKind = typeof LookupKindSchema.Type;

export type CompletedLookup = typeof CompletedLookupSchema.Type;

type WireObservation = Pick<
  CompletedLookup,
  "t0" | "t1" | "upstreamStatus" | "upstreamTag"
>;

export interface LookupCapture {
  readonly correlationId: string;
  readonly kind: LookupKind;
  readonly complete: (candidateDid: string, wire: WireObservation) => void;
  readonly active: () => boolean;
  readonly sendFailed: () => void;
}

export type LookupCaptureAtSend = () => LookupCapture | undefined;

export interface FixtureLookupBinding {
  readonly correlationId: string;
  readonly tokenDigest: string | null;
  readonly attempt?: string;
  readonly deadline?: number;
}

interface EvidenceLookupPort {
  readonly peer: (
    did: string,
    name: string,
    refresh?: number
  ) => Promise<
    | FleetLookupResult
    | {
        readonly challenge: {
          readonly correlationId: string;
          readonly expiresAt: number;
        };
      }
  >;
  readonly peerWithEvidence: (
    did: string,
    name: string,
    refresh: number | undefined,
    binding: FixtureLookupBinding & { readonly attempt: string }
  ) => Promise<FleetLookupResult>;
  readonly confirmLookupEvidence: (
    correlationId: string,
    attempt: string
  ) => Promise<void>;
}

type FixtureLookupResult = FleetLookupResult & {
  readonly confirmEvidence?: () => Promise<void>;
};

export const peerWithFixtureBinding = async (
  directory: EvidenceLookupPort,
  did: string,
  name: string,
  refresh: number | undefined,
  digest: () => Promise<string | null>,
  now: () => number,
  signal?: AbortSignal
): Promise<FixtureLookupResult> => {
  const deadline = now() + FIXTURE_LOOKUP_DEADLINE_MS;
  const observed = await directory.peer(did, name, refresh);

  if (!("challenge" in observed)) {
    return observed;
  }

  signal?.throwIfAborted();
  const { correlationId, expiresAt } = observed.challenge;
  const tokenDigest = now() < expiresAt ? await digest() : null;

  signal?.throwIfAborted();
  const attempt = base64url(crypto.getRandomValues(new Uint8Array(16)));

  const result = await directory.peerWithEvidence(did, name, refresh, {
    attempt,
    correlationId,
    deadline,
    tokenDigest,
  });

  return {
    ...result,
    confirmEvidence: async () => {
      await directory.confirmLookupEvidence(correlationId, attempt);
    },
  };
};

const FIXTURE_LOOKUP_DEADLINE_MS = 7000;

export const fixtureLookupBeforeDeadline = <A, E>(
  lookup: (signal: AbortSignal) => Promise<A>,
  unavailable: () => E,
  timedOut: () => E
) =>
  Effect.tryPromise({ catch: unavailable, try: lookup }).pipe(
    Effect.timeoutOrElse({
      duration: FIXTURE_LOOKUP_DEADLINE_MS,
      orElse: () => Effect.fail(timedOut()),
    })
  );

export const ArmedFixtureSchema = Schema.Struct({
  candidateDid: Schema.String.check(
    Schema.isPattern(/^did:web:[a-z0-9.-]+\.pi\.ratking-fleet\.invalid$/u)
  ),
  tokenDigest: LookupTokenDigest,
});

export type ArmedFixture = typeof ArmedFixtureSchema.Type;

const noWire = { t0: null, t1: null, upstreamStatus: null, upstreamTag: null };

export const tokenDigestOf = async (authorization: string | undefined) => {
  const bearer = authorization?.match(/^Bearer (?<token>[\w.-]+)$/iu)?.groups
    ?.token;

  return bearer === undefined
    ? null
    : await crypto.subtle
        .digest("SHA-256", new TextEncoder().encode(bearer))
        .then((hash) =>
          Array.from(new Uint8Array(hash), (byte) =>
            byte.toString(16).padStart(2, "0")
          ).join("")
        )
        .catch(() => null);
};

interface EvidenceWriter {
  readonly schedule: (write: () => CompletedLookup) => Promise<CompletedLookup>;
  readonly background: (task: Promise<void>) => void;
}

const WindowReason = Schema.Literals([
  "WindowClosed",
  "WindowExpired",
  "EvidenceWriteFailed",
  "UnexpectedUpstreamOutcome",
  "CachedFixtureLookup",
  "FixtureLookupCoolingDown",
  "LookupEvidenceAdmissionOff",
  "sendFailed:freshProbe",
  "sendFailed:fixedFixture",
]);

type WindowInvalidation = typeof WindowReason.Type;

const freshNegative = (record: CompletedLookup | null | undefined) =>
  record?.cached === false &&
  record.upstreamStatus === 404 &&
  record.upstreamTag === "NotRegistered";

export const armedLookupWindow = (
  arm: LookupArm,
  fixed: ArmedFixture,
  now: () => number,
  writer: EvidenceWriter
) => {
  const slots = new Map<LookupKind, CompletedLookup | null>();
  let fault: WindowInvalidation | null = null;
  let closed = false;
  let expired = false;
  let completed = false;
  let digestMismatch = 0;
  let fixedDeadline: number | undefined;

  let staged:
    | { readonly attempt: string; readonly publish: () => void }
    | undefined;

  const open = () => {
    expired ||= now() >= arm.expiresAt;

    return !closed && !expired;
  };

  const expireUnconfirmedSend = () => {
    if (
      fixedDeadline !== undefined &&
      now() >= fixedDeadline &&
      slots.get("fixedFixture") === null
    ) {
      fault ??= "sendFailed:fixedFixture";
    }
  };

  const active = () => {
    expireUnconfirmedSend();

    return !completed && open() && fault === null;
  };

  const invalidate = (reason: WindowInvalidation) => {
    if (!completed) {
      fault ??= reason;
    }
  };

  const { correlationId } = arm;

  const reserve = (
    kind: LookupKind,
    cached: boolean,
    attempt?: string,
    deadline?: number
  ): LookupCapture | undefined => {
    if (!active() || slots.has(kind)) {
      return undefined;
    }

    slots.set(kind, null);

    if (kind === "fixedFixture" && attempt !== undefined) {
      fixedDeadline = deadline;
    }

    let submitted = false;

    return {
      active,
      complete: (candidateDid, wire) => {
        if (!active() || submitted) {
          return;
        }

        submitted = true;

        const record = { ...wire, cached, candidateDid, correlationId, kind };

        const commit = async () => {
          try {
            const acknowledged = await writer.schedule(() => record);

            if (active()) {
              slots.set(kind, acknowledged);
              completed =
                freshNegative(slots.get("freshProbe")) &&
                freshNegative(slots.get("fixedFixture"));
            }
          } catch {
            invalidate("EvidenceWriteFailed");
          }
        };

        const publish = () => {
          try {
            writer.background(Promise.resolve().then(commit));
          } catch {
            invalidate("EvidenceWriteFailed");
          }
        };

        if (attempt === undefined) {
          publish();
        } else {
          staged = { attempt, publish };
        }
      },
      correlationId,
      kind,
      sendFailed: () => {
        if (active() && !submitted) {
          invalidate(`sendFailed:${kind}`);
        }
      },
    } satisfies LookupCapture;
  };

  return {
    active,
    close: () => {
      closed = true;
    },
    correlationId,
    expiresAt: arm.expiresAt,
    fixed: (attempt?: string, deadline?: number) =>
      reserve("fixedFixture", false, attempt, deadline),
    confirm: (attempt: string) => {
      if (active() && staged?.attempt === attempt) {
        const { publish } = staged;
        staged = undefined;
        fixedDeadline = undefined;
        publish();
      }
    },
    fixture: fixed,
    invalidate,
    noteDigestMismatch: () => {
      if (active() && digestMismatch < Number.MAX_SAFE_INTEGER) {
        digestMismatch += 1;
      }
    },
    open,
    probe: () => reserve("freshProbe", false),
    recordCachedFixed: (attempt?: string, deadline?: number) =>
      reserve("fixedFixture", true, attempt, deadline)?.complete(
        fixed.candidateDid,
        noWire
      ),
    read: () => {
      expireUnconfirmedSend();

      const records = [...slots.values()].filter((record) => record !== null);
      const diagnostics = digestMismatch === 0 ? {} : { digestMismatch };

      if (completed) {
        return {
          ...diagnostics,
          reason: null,
          records,
          status: "completed",
        } as const;
      }

      let reason = fault;

      if (reason === null && records.some(({ cached }) => cached)) {
        reason = "CachedFixtureLookup";
      }

      if (
        reason === null &&
        records.some(
          ({ upstreamStatus, upstreamTag }) =>
            upstreamStatus !== 404 || upstreamTag !== "NotRegistered"
        )
      ) {
        reason = "UnexpectedUpstreamOutcome";
      }

      if (reason === null && !open()) {
        reason = closed ? "WindowClosed" : "WindowExpired";
      }

      return {
        ...diagnostics,
        reason,
        records,
        status: reason === null ? "incomplete" : "invalid",
      } as const;
    },
  };
};

export type LookupWindow = ReturnType<typeof armedLookupWindow>;

export const LookupEvidenceInspection = Schema.Struct({
  digestMismatch: Schema.optionalKey(Schema.Int),
  reason: Schema.NullOr(WindowReason),
  records: Schema.Array(CompletedLookupSchema).check(Schema.isMaxLength(2)),
  status: Schema.Literals(["incomplete", "invalid", "completed"]),
});
