// oxlint-disable effecttsgo/node-builtin-import -- plays push services, browsers and mail servers outside the server.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeHttp2 from "node:http2";
import * as NodeNet from "node:net";
import * as NodeStreamConsumers from "node:stream/consumers";

import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";

import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import * as Mailer from "../notifications/Mailer.ts";
import * as Notifications from "../notifications/Notifications.ts";
import * as PhonePush from "../notifications/PhonePush.ts";
import { layerDb, TEST_CONFIG } from "./cloudDb.ts";

const listen = (server: NodeNet.Server) =>
  new Promise<number>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve((server.address() as NodeNet.AddressInfo).port)),
  );

export interface PushRequest {
  readonly path: string;
  readonly headers: Readonly<Record<string, string | Array<string> | undefined>>;
  readonly body: Buffer;
}
type PushAnswer = { readonly status: number; readonly body?: string };

/** The push service of a browser, or Google's. It keeps what it gets and answers what it is told to. */
export const startPushService = async () => {
  const received: Array<PushRequest> = [];
  const state: { answer: (request: PushRequest) => PushAnswer } = {
    answer: () => ({ status: 201 }),
  };
  const server = NodeHttp.createServer((request, response) => {
    void NodeStreamConsumers.buffer(request).then((body) => {
      const arrived = { path: request.url ?? "", headers: request.headers, body };
      received.push(arrived);
      const { status, body: text } = state.answer(arrived);
      response.writeHead(status).end(text);
    });
  });
  const port = await listen(server);
  return {
    origin: `http://127.0.0.1:${port}`,
    received,
    state,
    stop: () => new Promise((resolve) => server.close(resolve)),
  };
};

/** Apple's, which speaks HTTP/2 alone. */
export const startApns = async () => {
  const received: Array<PushRequest> = [];
  const state: { answer: PushAnswer } = { answer: { status: 200 } };
  const sessions = new Set<NodeHttp2.ServerHttp2Session>();
  const server = NodeHttp2.createServer();
  server.on("session", (session) => sessions.add(session));
  server.on("stream", (stream, headers) => {
    void NodeStreamConsumers.buffer(stream).then((body) => {
      received.push({ path: String(headers[":path"]), headers, body });
      stream.respond({ ":status": state.answer.status });
      stream.end(state.answer.body);
    });
  });
  const port = await listen(server as unknown as NodeNet.Server);
  return {
    origin: `http://127.0.0.1:${port}`,
    received,
    state,
    /** How many connections were opened. */
    connections: () => sessions.size,
    stop: () => {
      for (const session of sessions) session.destroy();
      return new Promise((resolve) => server.close(resolve));
    },
  };
};

/** A browser that subscribed: its keys, and how it reads what the push service hands it. */
export const makeBrowserSubscription = (origin: string, name: string) => {
  const ecdh = NodeCrypto.createECDH("prime256v1");
  const publicKey = ecdh.generateKeys();
  const auth = NodeCrypto.randomBytes(16);
  const hkdf = (secret: Buffer, salt: Buffer, info: string | Buffer, length: number) =>
    Buffer.from(NodeCrypto.hkdfSync("sha256", secret, salt, info, length));
  return {
    subscription: {
      endpoint: `${origin}/push/${name}`,
      p256dh: publicKey.toString("base64url"),
      auth: auth.toString("base64url"),
    },
    read: (body: Buffer) => {
      const salt = body.subarray(0, 16);
      const sender = body.subarray(21, 21 + body[20]!);
      const sealed = body.subarray(21 + body[20]!);
      const info = Buffer.concat([Buffer.from("WebPush: info\0"), publicKey, sender]);
      const secret = hkdf(ecdh.computeSecret(sender), auth, info, 32);
      const key = hkdf(secret, salt, "Content-Encoding: aes128gcm\0", 16);
      const nonce = hkdf(secret, salt, "Content-Encoding: nonce\0", 12);
      const decipher = NodeCrypto.createDecipheriv("aes-128-gcm", key, nonce);
      decipher.setAuthTag(sealed.subarray(-16));
      const padded = Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]);
      return JSON.parse(padded.subarray(0, padded.lastIndexOf(2)).toString()) as Record<
        string,
        unknown
      >;
    },
  };
};

export interface ReceivedMail {
  readonly to: string;
  /** As it was sent, with soft line breaks taken out. */
  readonly source: string;
}

/** Takes mail without a password or TLS. */
export const startSmtpServer = async () => {
  const received: Array<ReceivedMail> = [];
  const state: {
    /** What it answers to a recipient. */
    recipientCode: number;
    /** While set, it is called with each connection, which never gets an answer. */
    hang: (() => void) | null;
  } = { recipientCode: 250, hang: null };
  const sockets = new Set<NodeNet.Socket>();
  const server = NodeNet.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buffered = "";
    let to = "";
    let isData = false;
    const say = (line: string) => socket.write(`${line}\r\n`);
    socket.setEncoding("utf8");
    socket.on("error", () => {});
    if (state.hang) return state.hang();
    say("220 test");
    socket.on("data", (chunk: string) => {
      buffered += chunk;
      while (true) {
        const end = buffered.indexOf(isData ? "\r\n.\r\n" : "\r\n");
        if (end < 0) return;
        const text = buffered.slice(0, end);
        buffered = buffered.slice(end + (isData ? 5 : 2));
        if (isData) {
          isData = false;
          const source = text
            .replace(/=\r\n/g, "")
            .replace(/=([0-9A-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
          received.push({ to, source });
          say("250 ok");
        } else if (/^RCPT TO/i.test(text)) {
          to = /<(.*)>/.exec(text)?.[1] ?? "";
          say(`${state.recipientCode} recipient`);
        } else if (/^DATA/i.test(text)) {
          isData = true;
          say("354 go on");
        } else if (/^QUIT/i.test(text)) {
          say("221 bye");
          socket.end();
        } else say("250 ok");
      }
    });
  });
  const port = await listen(server);
  return {
    url: `smtp://127.0.0.1:${port}`,
    received,
    state,
    stop: () => {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(resolve));
    },
  };
};

/** The service without its server, so no worker takes a notification before a test does. */
export const startNotifications = async (
  services: Record<"apple" | "google", { readonly origin: string }>,
  overrides: Partial<CloudConfig.CloudConfig["Service"]>,
) => {
  const runtime = ManagedRuntime.make(
    Notifications.layer.pipe(
      Layer.provide([Mailer.layer, PhonePush.layer]),
      Layer.provideMerge(layerDb),
      Layer.provide(
        Layer.succeed(CloudConfig.CloudConfig, {
          ...TEST_CONFIG,
          // Lets it reach the services on this machine.
          publicOrigin: "http://127.0.0.1:8080",
          ...overrides,
        }),
      ),
      Layer.provide(
        Layer.succeed(PhonePush.PushServices, {
          apnsProduction: services.apple.origin,
          apnsSandbox: "http://127.0.0.1:1",
          fcm: services.google.origin,
          googleToken: `${services.google.origin}/token`,
        }),
      ),
    ),
  );
  return {
    db: await runtime.runPromise(Effect.map(CloudDb.CloudDb, ({ handle }) => handle)),
    use: <A, E>(
      use: (service: Notifications.Notifications["Service"]) => Effect.Effect<A, E>,
    ): Promise<A> => runtime.runPromise(Effect.flatMap(Notifications.Notifications, use)),
    /** Runs the worker of `server.ts` until the returned function is called. */
    work: () => {
      const worker = runtime.runFork(Notifications.deliverNotifications);
      return () => runtime.runPromise(Fiber.interrupt(worker));
    },
    stop: () => runtime.dispose(),
  };
};
export type NotificationService = Awaited<ReturnType<typeof startNotifications>>;
