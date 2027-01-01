// oxlint-disable effecttsgo/node-builtin-import -- checks at startup that a push key can be read.
import * as NodeCrypto from "node:crypto";

import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

const Origin = Schema.String.check(
  Schema.makeFilter(
    (value) => (URL.canParse(value) && new URL(value).origin === value) || "must be a bare origin",
  ),
);
const Hostname = Schema.String.check(
  Schema.isPattern(
    /^(?=.{1,220}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/,
  ),
);

const PreviousAuthSecret = Schema.RedactedFromValue(Schema.Trim.check(Schema.isMinLength(32)));

// Docker Compose passes a setting nobody filled in as an empty text.
const text = (name: string) => Config.String(name).pipe(Config.withDefault(""));
const secret = (name: string) => Config.Redacted(name).pipe(Config.withDefault(Redacted.make("")));
const list = (name: string) =>
  Config.Array(Schema.Trim.check(Schema.isMinLength(1)), name).pipe(
    Config.withDefault<ReadonlyArray<string>>([]),
  );

const environment = Config.all({
  databaseUrl: Config.Redacted("DATABASE_URL"),
  host: Config.String("HOST").pipe(Config.withDefault("0.0.0.0")),
  port: Config.Port("PORT").pipe(Config.withDefault(8080)),
  /** Where clients reach this server: the OAuth issuer, relay issuer and DPoP `htu` base. */
  publicOrigin: Config.schema(Origin, "CABRICODE_PUBLIC_ORIGIN"),
  /** The web app first, then any other browser origin allowed to call this server. */
  webOrigins: Config.Array(Origin, "CABRICODE_WEB_ORIGINS"),
  /** Where the admin dashboard is, for the link to it. Empty when nobody said. */
  adminOrigin: Config.schema(
    Schema.Union([Schema.Literal(""), Origin]),
    "CABRICODE_ADMIN_ORIGIN",
  ).pipe(Config.withDefault("")),
  tunnelBaseDomain: Config.schema(Hostname, "TUNNEL_BASE_DOMAIN"),
  authSecret: Config.schema(
    Schema.RedactedFromValue(Schema.String.check(Schema.isMinLength(32))),
    "BETTER_AUTH_SECRET",
  ),
  /** Only ever read with, for what `reencrypt-secrets` has not moved to `authSecret` yet. */
  previousAuthSecrets: Config.Array(PreviousAuthSecret, "BETTER_AUTH_PREVIOUS_SECRETS").pipe(
    Config.withDefault<ReadonlyArray<Redacted.Redacted<string>>>([]),
  ),
  bootstrapSecret: Config.option(
    Config.schema(
      Schema.RedactedFromValue(Schema.String.check(Schema.isMinLength(16))),
      "CABRICODE_BOOTSTRAP_SECRET",
    ),
  ),
  allowPublicSignup: Config.Boolean("CABRICODE_ALLOW_PUBLIC_SIGNUP").pipe(
    Config.withDefault(false),
  ),
  /** Older audit log entries are deleted. */
  auditRetentionDays: Config.schema(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 36_500 })),
    "CABRICODE_AUDIT_RETENTION_DAYS",
  ).pipe(Config.withDefault(365)),
  /** Trust the last `X-Forwarded-For` hop. Only behind a proxy that sets it. */
  trustProxy: Config.Boolean("CABRICODE_TRUST_PROXY").pipe(Config.withDefault(false)),
  /** `smtp://user:password@host:587` or `smtps://…:465`. */
  CABRICODE_SMTP_URL: secret("CABRICODE_SMTP_URL"),
  CABRICODE_SMTP_FROM: text("CABRICODE_SMTP_FROM"),
  CABRICODE_APNS_TEAM_ID: text("CABRICODE_APNS_TEAM_ID"),
  CABRICODE_APNS_KEY_ID: text("CABRICODE_APNS_KEY_ID"),
  CABRICODE_APNS_PRIVATE_KEY: secret("CABRICODE_APNS_PRIVATE_KEY"),
  CABRICODE_APNS_BUNDLE_IDS: list("CABRICODE_APNS_BUNDLE_IDS"),
  CABRICODE_FCM_SERVICE_ACCOUNT: secret("CABRICODE_FCM_SERVICE_ACCOUNT"),
  CABRICODE_FCM_PACKAGE_NAMES: list("CABRICODE_FCM_PACKAGE_NAMES"),
});

/** Names the setting and never what it holds. */
export class DeliveryConfigError extends Schema.TaggedError<DeliveryConfigError>()(
  "DeliveryConfigError",
  { setting: Schema.String, problem: Schema.String },
) {
  override get message(): string {
    return `${this.setting} ${this.problem}`;
  }
}

const plain = (value: string | Redacted.Redacted<string> | ReadonlyArray<string>) =>
  (Redacted.isRedacted(value) ? Redacted.value(value) : value).toString().trim();

/** False when none is set. Half of them would leave people waiting for what never comes. */
const areSet = (settings: Readonly<Record<string, Parameters<typeof plain>[0]>>) => {
  const names = Object.keys(settings);
  const missing = names.find((name) => plain(settings[name]!) === "");
  const given = names.find((name) => plain(settings[name]!) !== "");
  return missing && given
    ? Effect.fail(
        new DeliveryConfigError({ setting: missing, problem: `is needed next to ${given}.` }),
      )
    : Effect.succeed(given !== undefined);
};

/** An environment file holds a key on one line. */
const parsePrivateKey = (setting: string, pem: string) =>
  Effect.try({
    try: () => {
      const unfolded = pem.replaceAll("\\n", "\n").trim();
      NodeCrypto.createPrivateKey(unfolded);
      return Redacted.make(unfolded);
    },
    catch: () => new DeliveryConfigError({ setting, problem: "holds no readable private key." }),
  });

const decodeServiceAccount = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      project_id: Schema.NonEmptyString,
      client_email: Schema.NonEmptyString,
      private_key: Schema.NonEmptyString,
    }),
  ),
);

const cloudConfig = Effect.gen(function* () {
  const {
    CABRICODE_SMTP_URL,
    CABRICODE_SMTP_FROM,
    CABRICODE_APNS_TEAM_ID,
    CABRICODE_APNS_KEY_ID,
    CABRICODE_APNS_PRIVATE_KEY,
    CABRICODE_APNS_BUNDLE_IDS,
    CABRICODE_FCM_SERVICE_ACCOUNT,
    CABRICODE_FCM_PACKAGE_NAMES,
    ...config
  } = yield* environment;

  const hasSmtp = yield* areSet({ CABRICODE_SMTP_URL, CABRICODE_SMTP_FROM });
  const smtpUrl = plain(CABRICODE_SMTP_URL);
  if (hasSmtp && !/^smtps?:$/.test(URL.canParse(smtpUrl) ? new URL(smtpUrl).protocol : "")) {
    return yield* new DeliveryConfigError({
      setting: "CABRICODE_SMTP_URL",
      problem: "has to start with smtp:// or smtps://.",
    });
  }

  const hasApns = yield* areSet({
    CABRICODE_APNS_TEAM_ID,
    CABRICODE_APNS_KEY_ID,
    CABRICODE_APNS_PRIVATE_KEY,
    CABRICODE_APNS_BUNDLE_IDS,
  });

  const hasFcm = yield* areSet({ CABRICODE_FCM_SERVICE_ACCOUNT, CABRICODE_FCM_PACKAGE_NAMES });
  const account = hasFcm
    ? yield* decodeServiceAccount(plain(CABRICODE_FCM_SERVICE_ACCOUNT)).pipe(
        Effect.mapError(
          () =>
            // oxlint-disable-next-line t3code/require-error-cause -- it quotes the key it could not read
            new DeliveryConfigError({
              setting: "CABRICODE_FCM_SERVICE_ACCOUNT",
              problem: "is not the JSON key of a Firebase service account.",
            }),
        ),
      )
    : null;

  return {
    ...config,
    /** Null without a mail server. */
    smtp: hasSmtp ? { url: Redacted.make(smtpUrl), from: plain(CABRICODE_SMTP_FROM) } : null,
    /** Apple's push service, for the builds of the iPhone app that this key belongs to. */
    apns: hasApns
      ? {
          teamId: plain(CABRICODE_APNS_TEAM_ID),
          keyId: plain(CABRICODE_APNS_KEY_ID),
          privateKey: yield* parsePrivateKey(
            "CABRICODE_APNS_PRIVATE_KEY",
            plain(CABRICODE_APNS_PRIVATE_KEY),
          ),
          bundleIds: CABRICODE_APNS_BUNDLE_IDS,
        }
      : null,
    /** Google's, for the builds of the Android app that belong to the same Firebase project. */
    fcm: account && {
      projectId: account.project_id,
      clientEmail: account.client_email,
      privateKey: yield* parsePrivateKey("CABRICODE_FCM_SERVICE_ACCOUNT", account.private_key),
      packageNames: CABRICODE_FCM_PACKAGE_NAMES,
    },
  };
});

export class CloudConfig extends Context.Service<CloudConfig, Effect.Success<typeof cloudConfig>>()(
  "@cabricode/cloud/config/CloudConfig",
) {}

/** What stored secrets are read with. */
export type AuthSecrets = Pick<CloudConfig["Service"], "authSecret" | "previousAuthSecrets">;

export const layer = Layer.effect(CloudConfig, Effect.map(cloudConfig, CloudConfig.of));
