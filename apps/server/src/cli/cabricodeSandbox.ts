import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";

import packageJson from "../../package.json" with { type: "json" };
import * as CabriCodeSandboxEnrollment from "../cloud/CabriCodeSandboxEnrollment.ts";
import * as EnvironmentKeys from "../cloud/environmentKeys.ts";
import * as HostEnrollment from "../cloud/HostEnrollment.ts";
import { relayUrlConfig } from "../cloud/publicConfig.ts";
import { projectLocationFlags } from "./config.ts";
import { requireConnectAllowed, runCloudCommand } from "./connect.ts";

const fail = (userMessage: string) =>
  Effect.fail(new CliError.UserError({ cause: "connect-redeem", userMessage }));

/** Read from the environment alone: an argument would show in the list of processes. */
const launchConfig = Config.all({
  token: Config.Redacted("CABRICODE_SANDBOX_ENROLLMENT_TOKEN").pipe(Config.option),
  instanceId: Config.NonEmptyString("CABRICODE_SANDBOX_INSTANCE_ID").pipe(Config.option),
  /** What the start script could not do with the repository, for the person who launched it. */
  repoProblem: Config.NonEmptyString("CABRICODE_SANDBOX_REPO_PROBLEM").pipe(Config.option),
});

export const connectRedeemCommand = Command.make("redeem", projectLocationFlags).pipe(
  Command.withDescription(
    "Link a CabriCode sandbox to CabriCode Cloud, without a sign-in. For a sandbox's start script: run it once before `cabricode serve`, with CABRICODE_SANDBOX_ENROLLMENT_TOKEN and CABRICODE_SANDBOX_INSTANCE_ID as the provisioner set them.",
  ),
  Command.withHandler((flags) =>
    runCloudCommand(
      flags,
      Effect.gen(function* () {
        const { token, instanceId, repoProblem } = yield* launchConfig;
        if (Option.isNone(token) || Option.isNone(instanceId)) {
          return yield* fail(
            "This is not a sandbox that CabriCode Cloud launched: CABRICODE_SANDBOX_ENROLLMENT_TOKEN and CABRICODE_SANDBOX_INSTANCE_ID are not set.",
          );
        }
        yield* requireConnectAllowed;
        yield* CabriCodeSandboxEnrollment.redeemSandboxToken({
          relayUrl: yield* relayUrlConfig,
          instanceId: instanceId.value,
          token: token.value,
          repoProblem: Option.getOrUndefined(repoProblem),
          reported: yield* HostEnrollment.hostReported(packageJson.version),
        }).pipe(
          Effect.provide(EnvironmentKeys.layer),
          Effect.catchTags({ SandboxEnrollmentError: ({ message }) => fail(message) }),
        );
        yield* Console.log("Approved. This sandbox links itself once `cabricode serve` runs.");
      }),
      { quietLogs: true },
    ),
  ),
);
