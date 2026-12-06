import { WatchInspection } from "@mischief/core";
import type { Watch, WatchFiring, WatchState } from "@mischief/core";
import { Schema } from "effect";

import type { CheckResult } from "./watch-check.js";

export const WatchDelivery = Schema.Struct({
  name: Schema.String,
  wake: Schema.Boolean,
  ownerNotice: Schema.Boolean,
  envelope: Schema.optionalKey(Schema.String),
  attempts: Schema.optionalKey(Schema.Int),
});

const WatchPending = Schema.Struct({
  firing: WatchInspection.fields.firings.value,
  deadline: Schema.optionalKey(Schema.Finite),
  deliveries: Schema.NullOr(Schema.Array(WatchDelivery)),
});

export const WatchCheckpoint = Schema.Struct({
  ...WatchInspection.fields,
  requestHash: Schema.String,
  checkingDueAt: Schema.optionalKey(Schema.Finite),
  nextAt: Schema.NullOr(Schema.Finite),
  pending: Schema.NullOr(WatchPending),
});

export type Checkpoint = typeof WatchCheckpoint.Type;

export type Delivery = typeof WatchDelivery.Type;

type Firing = typeof WatchFiring.Type;

type Transition =
  | {
      readonly type: "tick";
      readonly dueAt: number;
      readonly retryAt: number;
    }
  | {
      readonly type: "check";
      readonly at: number;
      readonly dueAt: number;
      readonly deadline: number;
      readonly result: CheckResult;
      readonly firing: Firing | null;
    }
  | { readonly type: "sent"; readonly at: number }
  | {
      readonly type: "expire";
      readonly firing: Firing | null;
      readonly reason?: string;
    }
  | { readonly type: "stop"; readonly state: "done" | "cancelled" };

const intervalMs = (watch: typeof Watch.Type) => watch.intervalSeconds * 1000;

const following = (watch: typeof Watch.Type, at: number) =>
  Math.min(watch.expiresAt, at + intervalMs(watch));

export const newCheckpoint = (
  watch: typeof Watch.Type,
  requestHash: string
): Checkpoint => ({
  watch,
  requestHash,
  cursor: null,
  evidence: [],
  firings: [],
  lastCheck: null,
  nextAt: following(watch, watch.armedAt),
  pending: null,
});

const setState = (
  record: Checkpoint,
  state: typeof WatchState.Type,
  nextAt: number | null
): Checkpoint => ({
  ...record,
  nextAt,
  watch: { ...record.watch, state },
});

const onceDelivered = (watch: typeof Watch.Type, firing: Firing, at: number) =>
  watch.kind === "once" &&
  (at < watch.expiresAt || firing.undelivered === undefined);

export const transitionWatch = (
  record: Checkpoint,
  event: Transition
): Checkpoint => {
  const { watch } = record;

  switch (event.type) {
    case "stop": {
      return record.nextAt === null
        ? record
        : setState({ ...record, pending: null }, event.state, null);
    }

    case "expire": {
      const firings =
        event.firing === null
          ? record.firings
          : [...record.firings, event.firing].slice(-20);

      const expired = setState(
        { ...record, pending: null, firings },
        "expired",
        null
      );

      return event.reason === undefined
        ? expired
        : { ...expired, expiryReason: event.reason };
    }

    case "tick": {
      if (watch.state !== "armed" && watch.state !== "checking") {
        return record;
      }

      return {
        ...setState(record, "checking", event.retryAt),
        checkingDueAt: event.dueAt,
      };
    }

    case "check": {
      const { at, dueAt, deadline, result, firing } = event;
      const { checkingDueAt: _checkingDueAt, ...settled } = record;

      const checked = {
        ...settled,
        lastCheck: {
          at,
          dueAt,
          detail: result.detail,
          outcome: result.outcome,
        },
        evidence:
          result.outcome === "true"
            ? [...record.evidence, { at, text: result.evidence }].slice(-20)
            : record.evidence,
      };

      if (firing !== null) {
        const pending = { firing, deliveries: null };
        const late = at >= watch.expiresAt;

        return setState(
          {
            ...checked,
            cursor: firing.cursor,
            pending: late ? { ...pending, deadline } : pending,
          },
          "fired",
          Math.min(late ? deadline : watch.expiresAt, at + 60_000)
        );
      }

      return at >= watch.expiresAt
        ? setState(checked, "expired", null)
        : setState(checked, "armed", following(watch, at));
    }

    case "sent": {
      if (record.pending === null) {
        return record;
      }

      const delivered = {
        ...record,
        firings: [...record.firings, record.pending.firing].slice(-20),
        pending: null,
      };

      if (onceDelivered(watch, record.pending.firing, event.at)) {
        return setState(delivered, "done", null);
      }

      if (event.at >= watch.expiresAt) {
        return setState(delivered, "expired", null);
      }

      return setState(delivered, "armed", following(watch, event.at));
    }

    default: {
      return event satisfies never;
    }
  }
};
