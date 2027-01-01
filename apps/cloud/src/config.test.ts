// oxlint-disable effecttsgo/node-builtin-import -- makes the keys an operator would.
import * as NodeCrypto from "node:crypto";

import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { expect, it } from "vite-plus/test";

import * as CloudConfig from "./config.ts";

const pem = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" })
  .privateKey.export({ format: "pem", type: "pkcs8" })
  .toString();
const APNS = {
  CABRICODE_APNS_TEAM_ID: "TEAM",
  CABRICODE_APNS_KEY_ID: "KEY",
  CABRICODE_APNS_PRIVATE_KEY: pem.replaceAll("\n", "\\n"),
  CABRICODE_APNS_BUNDLE_IDS: "com.acme.code, com.acme.beta",
};
const UNSET = {
  CABRICODE_SMTP_URL: "",
  CABRICODE_SMTP_FROM: "",
  CABRICODE_APNS_TEAM_ID: "",
  CABRICODE_APNS_KEY_ID: "",
  CABRICODE_APNS_PRIVATE_KEY: "",
  CABRICODE_APNS_BUNDLE_IDS: "",
  CABRICODE_FCM_SERVICE_ACCOUNT: "",
  CABRICODE_FCM_PACKAGE_NAMES: "",
};
const configWith = (env: Record<string, string>) =>
  Effect.service(CloudConfig.CloudConfig).pipe(
    Effect.provide(
      Layer.provide(
        CloudConfig.layer,
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: {
              DATABASE_URL: "postgres://x",
              CABRICODE_PUBLIC_ORIGIN: "https://cloud.acme.test",
              CABRICODE_WEB_ORIGINS: "https://app.acme.test",
              TUNNEL_BASE_DOMAIN: "tunnel.acme.test",
              BETTER_AUTH_SECRET: "x".repeat(32),
              ...env,
            },
          }),
        ),
      ),
    ),
    Effect.runPromise,
  );

it("sends nothing by mail or to phones until it is set up, also when left empty", async () => {
  for (const env of [{}, UNSET]) {
    expect(await configWith(env)).toMatchObject({ smtp: null, apns: null, fcm: null });
  }
});

it("reads a key from one line, next to the builds it is for", async () => {
  const { apns, fcm } = await configWith({ ...UNSET, ...APNS });
  expect(fcm).toBeNull();
  expect(apns!.bundleIds).toEqual(["com.acme.code", "com.acme.beta"]);
  expect(Redacted.value(apns!.privateKey)).toBe(pem.trim());
});

it("does not start with half a setup, and names the setting but not what it holds", async () => {
  for (const [env, setting] of [
    [{ ...APNS, CABRICODE_APNS_KEY_ID: "" }, "CABRICODE_APNS_KEY_ID"],
    [{ ...APNS, CABRICODE_APNS_PRIVATE_KEY: "hunter2" }, "CABRICODE_APNS_PRIVATE_KEY"],
    [{ CABRICODE_SMTP_URL: "smtp://a:hunter2@mail.test" }, "CABRICODE_SMTP_FROM"],
    [
      { CABRICODE_SMTP_URL: "https://a:hunter2@mail.test", CABRICODE_SMTP_FROM: "a@acme.test" },
      "CABRICODE_SMTP_URL",
    ],
    [
      {
        CABRICODE_FCM_SERVICE_ACCOUNT: '{"private_key":"hunter2"}',
        CABRICODE_FCM_PACKAGE_NAMES: "a",
      },
      "CABRICODE_FCM_SERVICE_ACCOUNT",
    ],
  ] as const) {
    const error = await configWith(env).catch((cause: unknown) => cause);
    expect(error).toMatchObject({ _tag: "DeliveryConfigError", setting });
    expect(String(error) + JSON.stringify(error)).not.toContain("hunter2");
  }
});
