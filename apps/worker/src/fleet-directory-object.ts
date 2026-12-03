// @effect-diagnostics asyncFunction:off -- Durable Object RPC is a Promise API.
import { DurableObject } from "cloudflare:workers";
import { Clock, Effect, Option, Result } from "effect";
import * as SecureRandom from "effect/crypto/SecureRandom";

import {
  fixtureDigestChallenge,
  fleetDirectoryAdmission,
} from "./fleet-directory-admission.js";
import { fleetDirectoryMode } from "./fleet-directory-mode.js";
import { verifyLookupArm } from "./fleet-lookup-arm.js";
import type { LookupEvidenceEnv, SignedLookupArm } from "./fleet-lookup-arm.js";
import { fleetLookupCache } from "./fleet-lookup-cache.js";
import { armedLookupWindow } from "./fleet-lookup-evidence.js";
import type {
  ArmedFixture,
  FixtureLookupBinding,
  LookupWindow,
} from "./fleet-lookup-evidence.js";
import { FleetRegistration } from "./fleet-registration.js";

export const FLEET_DIRECTORY = "fleet-admission";

export class FleetDirectory extends DurableObject<LookupEvidenceEnv> {
  private prepared?: string;
  private window?: LookupWindow;

  private readonly registration = FleetRegistration.ratKing(this.env);

  private readonly mode = fleetDirectoryMode(
    async (capture) =>
      await Effect.runPromise(
        FleetRegistration.use(({ probe }) => probe(capture)).pipe(
          Effect.provide(this.registration)
        )
      ),
    Date.now
  );

  private readonly lookup = fleetLookupCache(
    async (did, name, capture) =>
      await Effect.runPromise(
        FleetRegistration.use(({ peer }) => peer(did, name, capture)).pipe(
          Effect.provide(this.registration),
          Effect.result,
          Effect.map((result) =>
            Result.isSuccess(result)
              ? { document: result.success }
              : {
                  code: result.failure.code,
                  reason: result.failure.reason,
                  status: result.failure.status,
                }
          )
        )
      ),
    Date.now
  );

  private readonly admit = fleetDirectoryAdmission(this.mode, this.lookup, () =>
    this.currentWindow()
  );

  private currentWindow() {
    if (this.env.MISCHIEF_FLEET_ADMISSION !== "on") {
      this.window?.invalidate("LookupEvidenceAdmissionOff");
    }

    return this.window;
  }

  async peer(did: string, name: string, refresh?: number) {
    const challenge = fixtureDigestChallenge(this.currentWindow(), did);

    return challenge === null
      ? await this.admit(did, name, refresh)
      : { challenge };
  }

  async peerWithEvidence(
    did: string,
    name: string,
    refresh: number | undefined,
    binding: FixtureLookupBinding & { readonly attempt: string }
  ) {
    return await this.admit(did, name, refresh, binding);
  }

  confirmLookupEvidence(
    correlationId: string,
    attempt: string
  ): void | Promise<void> {
    const window = this.currentWindow();

    if (window?.correlationId === correlationId) {
      window.confirm(attempt);
    }
  }

  prepareLookupEvidence() {
    if (this.currentWindow()?.open() === true) {
      return null;
    }

    this.prepared = Effect.runSync(
      SecureRandom.SecureRandom.use((random) => random.uuidV4()).pipe(
        Effect.provide(SecureRandom.layerWebCrypto)
      )
    );

    return this.prepared;
  }

  async activateLookupEvidence(
    grant: typeof SignedLookupArm.Type,
    fixture: ArmedFixture
  ) {
    const window = this.currentWindow();

    if (this.env.MISCHIEF_FLEET_ADMISSION !== "on") {
      return "LookupEvidenceAdmissionOff";
    }

    const { prepared } = this;

    if (prepared === undefined || window?.open() === true) {
      return "LookupEvidenceNotPrepared";
    }

    const arm = await Effect.runPromise(
      verifyLookupArm(this.env, prepared, grant).pipe(Effect.option)
    );

    if (
      Option.isNone(arm) ||
      Effect.runSync(Clock.currentTimeMillis) >= arm.value.expiresAt
    ) {
      return "LookupArmRefused";
    }

    if (this.prepared !== prepared) {
      return "LookupEvidenceNotPrepared";
    }

    if (this.env.MISCHIEF_FLEET_ADMISSION !== "on") {
      return "LookupEvidenceAdmissionOff";
    }

    delete this.prepared;
    this.window = armedLookupWindow(arm.value, fixture, Date.now, {
      background: (task) => {
        this.waitForEvidence(task);
      },
      schedule: async (write) =>
        await Promise.resolve().then(() => {
          this.currentWindow();

          return write();
        }),
    });

    return "active";
  }

  protected waitForEvidence(task: Promise<void>) {
    this.ctx.waitUntil(task);
  }

  closeFleetLookupEvidence(correlationId: string) {
    const window = this.currentWindow();

    if (window?.correlationId !== correlationId) {
      return false;
    }

    window.close();

    return true;
  }

  inspectLookupEvidence(correlationId: string) {
    const window = this.currentWindow();

    return window?.correlationId === correlationId ? window.read() : null;
  }

  authenticated(did: string, generation: number) {
    this.lookup.authenticated(did, generation);
  }
}
