import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { createTransport } from "nodemailer";

import * as CloudConfig from "../config.ts";

const STEP_TIMEOUT_MS = 10_000;

export interface Mail {
  readonly to: string;
  readonly subject: string;
  /** Plain paragraphs. */
  readonly lines: ReadonlyArray<string>;
  /** The one thing to click. A one-time link may be in it, and no other secret may be anywhere. */
  readonly action?: { readonly label: string; readonly url: string };
  /** Why they get it. */
  readonly footer: string;
}

export class MailError extends Schema.TaggedError<MailError>()("MailError", {
  /** What the server said. Never holds the mail or the password. */
  detail: Schema.String,
  /** Sending it again would end the same. */
  permanent: Schema.Boolean,
}) {
  override get message(): string {
    return this.detail;
  }
}

/** Sends mail through the operator's SMTP server. */
export class Mailer extends Context.Service<
  Mailer,
  {
    /** False without `CABRICODE_SMTP_URL`; then `send` fails. */
    readonly enabled: boolean;
    /** Limit how often someone can cause one, by sender and by address, before you call it. */
    readonly send: (mail: Mail) => Effect.Effect<void, MailError>;
  }
>()("@cabricode/cloud/notifications/Mailer") {}

const escapeHtml = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const toText = ({ lines, action, footer }: Mail) =>
  [...lines, ...(action ? [`${action.label}: ${action.url}`] : []), "-- ", footer].join("\n\n");

/** No image and no remote file, so opening it tells nobody. */
const toHtml = ({ lines, action, footer }: Mail) =>
  [
    '<div style="font-family:system-ui,sans-serif;font-size:15px;line-height:1.5;max-width:36rem">',
    ...lines.map((line) => `<p>${escapeHtml(line)}</p>`),
    ...(action
      ? [`<p><a href="${escapeHtml(action.url)}">${escapeHtml(action.label)}</a></p>`]
      : []),
    `<p style="color:#666;font-size:13px">${escapeHtml(footer)}</p>`,
    "</div>",
  ].join("\n");

const describe = (cause: unknown) => {
  const code = cause instanceof Error ? Reflect.get(cause, "responseCode") : undefined;
  const reason = cause instanceof Error ? Reflect.get(cause, "code") : undefined;
  return new MailError({
    detail:
      typeof code === "number"
        ? `The mail server answered ${code}.`
        : `The mail server could not be used (${typeof reason === "string" ? reason : "unknown"}).`,
    permanent: typeof code === "number" && code >= 500 && reason !== "EAUTH",
  });
};

export const layer = Layer.effect(
  Mailer,
  Effect.gen(function* () {
    const { smtp } = yield* CloudConfig.CloudConfig;
    if (smtp === null) {
      return Mailer.of({
        enabled: false,
        send: Effect.fn("Mailer.send")(function* () {
          return yield* new MailError({ detail: "No mail server is set up.", permanent: true });
        }),
      });
    }
    const url = new URL(Redacted.value(smtp.url));
    const transport = createTransport({
      host: url.hostname.replace(/^\[|\]$/g, ""),
      port: Number(url.port) || (url.protocol === "smtps:" ? 465 : 587),
      secure: url.protocol === "smtps:",
      // A password never goes out in the clear, even where the server would take it.
      requireTLS: url.username !== "",
      ...(url.username && {
        auth: {
          user: decodeURIComponent(url.username),
          pass: decodeURIComponent(url.password),
        },
      }),
      connectionTimeout: STEP_TIMEOUT_MS,
      greetingTimeout: STEP_TIMEOUT_MS,
      socketTimeout: STEP_TIMEOUT_MS,
      dnsTimeout: STEP_TIMEOUT_MS,
      disableFileAccess: true,
      disableUrlAccess: true,
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => transport.close()));
    return Mailer.of({
      enabled: true,
      send: Effect.fn("Mailer.send")(function* (mail) {
        yield* Effect.tryPromise({
          try: () =>
            transport.sendMail({
              from: smtp.from,
              // As an object, or an address could name several.
              to: { name: "", address: mail.to },
              subject: mail.subject.replace(/\s+/g, " "),
              text: toText(mail),
              html: toHtml(mail),
              // Keeps out-of-office answers away.
              headers: { "auto-submitted": "auto-generated" },
            }),
          catch: describe,
        }).pipe(
          Effect.timeoutOrElse({
            duration: "40 seconds",
            orElse: () =>
              Effect.fail(
                new MailError({ detail: "The mail server took too long.", permanent: false }),
              ),
          }),
        );
      }),
    });
  }),
);
