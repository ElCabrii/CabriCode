import {
  checkCloudAddress,
  type CloudAddress,
  cloudAddressHost,
  type CloudAddressProblem,
  parseCloudAddress,
} from "@t3tools/shared/cabricodeCloudAddress";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as CliError from "effect/cli/CliError";
import * as Flag from "effect/cli/Flag";
import * as Prompt from "effect/cli/Prompt";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { CabriCodeCloudAddress } from "../cloud/cabricodeCloudAddress.ts";
import { RELAY_ENVIRONMENT_CREDENTIAL_SECRET } from "../cloud/config.ts";
import * as CliTokenManager from "../cloud/CliTokenManager.ts";
import { relayUrlConfig } from "../cloud/publicConfig.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";

export const cloudFlag = Flag.String("cloud").pipe(
  Flag.withDescription(
    "Your organization's CabriCode address, such as code.example.com. Saved on this machine.",
  ),
  Flag.optional,
);

const PROBLEMS: Record<CloudAddressProblem, string> = {
  invalid: "Enter an https address, such as code.example.com.",
  unreachable: "No answer from that address. Check it and your connection.",
  "not-cloud":
    "That address is not a CabriCode Cloud, or it runs a version too old for this CabriCode.",
};

const fail = (userMessage: string) =>
  Effect.fail(new CliError.UserError({ cause: "cloud-address", userMessage }));

/** The address this machine uses now, or undefined. */
export const currentCloudAddress = relayUrlConfig.pipe(
  Config.option,
  Effect.map(Option.getOrUndefined),
);

/**
 * Makes sure a cloud address is known before a sign-in: the one the policy names, the one from
 * `--cloud`, the one in use, or the answer to a question. Only an address that answers as a
 * CabriCode Cloud is saved.
 */
export const chooseCloudAddress = Effect.fn("cli.connect.choose_cloud")(function* (options: {
  readonly cloud: Option.Option<string>;
  /** False when nobody can answer, such as under `--json`. */
  readonly interactive?: boolean;
}) {
  const current = yield* currentCloudAddress;
  const fetchImpl = yield* FetchHttpClient.Fetch;
  const store = yield* CabriCodeCloudAddress;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const check = (value: string) => Effect.promise(() => checkCloudAddress(value, fetchImpl));

  const tokens = yield* CliTokenManager.CloudCliTokenManager;
  const use = (address: CloudAddress) =>
    // A sign-in whose cloud nobody knows must not reach this one.
    (current === undefined ? tokens.clear : Effect.void).pipe(
      Effect.andThen(
        store.save({ relayUrl: address.relayUrl, hostedAppUrl: address.hostedAppUrl }),
      ),
      Effect.andThen(
        options.interactive === false
          ? Effect.void
          : Console.log(`Using ${cloudAddressHost(address.relayUrl)}.`),
      ),
    );

  const named = Option.isSome(options.cloud) ? parseCloudAddress(options.cloud.value) : undefined;
  if (named === null) return yield* fail(PROBLEMS.invalid);
  if (named !== undefined && !ManagedLimits.allowsCloud(policy, named)) {
    return yield* ManagedLimits.refuseCloud(policy, named);
  }
  const wanted = named ?? ManagedLimits.requiredCloud(policy);

  if (wanted === undefined) {
    if (current !== undefined) return;
    const interactive = options.interactive ?? (process.stdin.isTTY && process.stdout.isTTY);
    if (!interactive) {
      return yield* fail(
        "No CabriCode Cloud address is set. Add `--cloud <address>`, such as `--cloud code.example.com`.",
      );
    }
    const answered = yield* Ref.make<CloudAddress | undefined>(undefined);
    yield* Prompt.run(
      Prompt.String({
        message: "Your organization's CabriCode address:",
        validate: Effect.fn("cli.connect.check_cloud_answer")(function* (value: string) {
          const result = yield* check(value);
          if (result.status !== "ok") return yield* Effect.fail(PROBLEMS[result.status]);
          yield* Ref.set(answered, result);
          return value;
        }),
      }),
    );
    const address = yield* Ref.get(answered);
    return address === undefined ? yield* fail(PROBLEMS.invalid) : yield* use(address);
  }

  if (wanted === current) return;
  if (current !== undefined) {
    if (store.fixedByEnvironment) {
      return yield* fail(`T3CODE_RELAY_URL is set to ${current}. Remove it to use ${wanted}.`);
    }
    // A sign-in or link of the old cloud must never reach the new one.
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    if (
      (yield* tokens.hasCredential.pipe(Effect.orElseSucceed(() => true))) ||
      Option.isSome(yield* secrets.get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET))
    ) {
      return yield* fail(
        `This machine is connected to ${cloudAddressHost(current)}. Run \`cabricode connect logout\` first.`,
      );
    }
  }
  const result = yield* check(wanted);
  if (result.status !== "ok") return yield* fail(PROBLEMS[result.status]);
  return yield* use(result);
});
