import {
  DidResolver,
  Document,
  staticResolver,
} from "@rat-king/mailbox-client/auth";
import { Config, Effect, Schema } from "effect";

import { LookupIssuerCommit } from "../worker/src/fleet-lookup-evidence.ts";

const lookupOperatorDid = "did:web:operator.ratking-fleet.invalid";

const operatorKey = `${lookupOperatorDid}#atproto`;

const isLookupOperator = (did: string) =>
  did.toLowerCase() === lookupOperatorDid;

const CallerIds = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ id: Schema.String }))
);

const Grants = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.Unknown)
);

const OperatorDocument = Schema.fromJsonString(Document);

class LookupEvidenceConfigRefused extends Schema.TaggedError<
  LookupEvidenceConfigRefused,
  { readonly brand: unique symbol }
>()("LookupEvidenceConfigRefused", { reason: Schema.String }) {}

const refused = (reason: string) => new LookupEvidenceConfigRefused({ reason });

interface OrdinaryAuthority {
  readonly callers: string;
  readonly deskWakeSender: string | undefined;
  readonly mailReach: string;
  readonly peonGrants: string;
}

const ordinaryAuthority = Effect.fn("lookupEvidence.ordinaryAuthority")(
  function* ordinaryAuthority(input: OrdinaryAuthority) {
    const callers = yield* Schema.decodeEffect(CallerIds)(input.callers);
    const mail = yield* Schema.decodeEffect(Grants)(input.mailReach);
    const peons = yield* Schema.decodeEffect(Grants)(input.peonGrants);

    return [
      ...callers.map(({ id }) => id),
      ...Object.keys(mail),
      ...Object.keys(peons),
      ...(input.deskWakeSender === undefined ? [] : [input.deskWakeSender]),
    ];
  },
  Effect.mapError(() =>
    refused(
      "Cannot verify operator isolation. Supply valid caller and grant JSON before rendering lookup evidence."
    )
  )
);

export const lookupEvidenceVars = Effect.fn("lookupEvidence.celldVars")(
  function* lookupEvidenceVars(authority: OrdinaryAuthority) {
    const values = yield* Config.all({
      MISCHIEF_ARM_OPERATOR: Config.String("MISCHIEF_ARM_OPERATOR").pipe(
        Config.withDefault("")
      ),
      MISCHIEF_LOOKUP_ISSUER_COMMIT: Config.String(
        "MISCHIEF_LOOKUP_ISSUER_COMMIT"
      ).pipe(Config.withDefault("")),
      MISCHIEF_LOOKUP_OPERATOR_DOCUMENT: Config.String(
        "MISCHIEF_LOOKUP_OPERATOR_DOCUMENT"
      ).pipe(Config.withDefault("")),
    });

    const operator = values.MISCHIEF_ARM_OPERATOR.trim();
    const rawCommit = values.MISCHIEF_LOOKUP_ISSUER_COMMIT;
    const rawDocument = values.MISCHIEF_LOOKUP_OPERATOR_DOCUMENT.trim();

    if (operator === "" && rawCommit === "" && rawDocument === "") {
      return {};
    }

    if (operator === "" || rawCommit === "" || rawDocument === "") {
      return yield* refused(
        "Set all three lookup evidence bindings together, or leave all three unset."
      );
    }

    if (operator !== lookupOperatorDid) {
      return yield* refused(
        "Set MISCHIEF_ARM_OPERATOR to the existing Rat King lookup operator DID."
      );
    }

    const issuerCommit = yield* Schema.decodeEffect(LookupIssuerCommit)(
      rawCommit
    ).pipe(
      Effect.mapError(() =>
        refused(
          "Set MISCHIEF_LOOKUP_ISSUER_COMMIT to the full 40-character lowercase Rat King build commit, not a branch or abbreviated SHA."
        )
      )
    );

    const document = yield* Schema.decodeEffect(OperatorDocument)(rawDocument, {
      onExcessProperty: "error",
    }).pipe(
      Effect.mapError(() =>
        refused(
          "Set MISCHIEF_LOOKUP_OPERATOR_DOCUMENT to a public DID document with no private JWK fields or extra metadata."
        )
      )
    );

    const methods = document.verificationMethod.filter(
      ({ id }) => id === operatorKey
    );

    const [method] = methods;

    if (
      document.id !== operator ||
      !document.authentication.includes(operatorKey) ||
      methods.length !== 1 ||
      method?.controller !== operator
    ) {
      return yield* refused(
        "Supply the operator document with exactly one matching #atproto verification method controlled by that DID."
      );
    }

    if ((yield* ordinaryAuthority(authority)).some(isLookupOperator)) {
      return yield* refused(
        "Keep the lookup operator out of ordinary callers, peon grants, mail grants and desk-wake authority."
      );
    }

    const signingDocument = {
      authentication: [operatorKey],
      id: operator,
      keyAgreement: [],
      verificationMethod: [method],
    };

    yield* DidResolver.use((resolver) =>
      resolver.resolve(operator, operatorKey, "authentication")
    ).pipe(
      Effect.provide(staticResolver([signingDocument])),
      Effect.mapError(() =>
        refused(
          "The operator #atproto key is not a usable public P-256 signing key. Supply the reviewed public document."
        )
      )
    );

    return {
      MISCHIEF_ARM_OPERATOR: operator,
      MISCHIEF_LOOKUP_ISSUER_COMMIT: issuerCommit,
      MISCHIEF_LOOKUP_OPERATOR_DOCUMENT: JSON.stringify(signingDocument),
    };
  }
);
