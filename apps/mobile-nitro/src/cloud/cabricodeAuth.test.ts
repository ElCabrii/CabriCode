import { assert, it } from "@effect/vitest";

import { makeCabriCodeAuth, SESSION_STORAGE_KEY } from "./cabricodeAuth.ts";

const code = { token: "one-time", state: "state", code_verifier: "verifier" };
const user = { id: "user-1", email: "ada@example.com" };

function makeHarness() {
  const items = new Map<string, string>();
  const requests: Array<{ readonly path: string; readonly init: RequestInit }> = [];
  let answer: () => Response = () => Response.json(null);
  const auth = makeCabriCodeAuth({
    relayUrl: () => "https://cloud.example.com",
    storage: () => ({
      getSecureItem: (key) => items.get(key),
      setSecureItem: (key, value) => void items.set(key, value),
      removeSecureItem: (key) => void items.delete(key),
    }),
    fetch: async (url, init) => {
      requests.push({ path: new URL(String(url)).pathname, init: init ?? {} });
      return answer();
    },
  });
  return {
    auth,
    items,
    requests,
    answerWith: (next: () => Response) => {
      answer = next;
    },
    signIn: async () => {
      answer = () =>
        Response.json({ token: "raw", user }, { headers: { "set-auth-token": "signed" } });
      await auth.signInWithCode(code);
    },
  };
}

const offline = () => {
  throw new TypeError("Network request failed");
};

it("signs in with the signed token and sends no cookies", async () => {
  const { auth, requests, answerWith, signIn } = makeHarness();
  await signIn();
  answerWith(() => Response.json({ token: "jwt" }));
  assert.strictEqual(await auth.port.getJwt(), "jwt");
  const { path, init } = requests.at(-1)!;
  assert.strictEqual(path, "/api/auth/token");
  assert.strictEqual(new Headers(init.headers).get("authorization"), "Bearer signed");
  assert.isTrue(requests.every((request) => request.init.credentials === "omit"));
});

it("names the cloud in the session, also in one an older build stored", async () => {
  const { auth, items, answerWith } = makeHarness();
  items.set(SESSION_STORAGE_KEY, JSON.stringify({ token: "older", user }));
  answerWith(offline);
  assert.deepStrictEqual(await auth.port.getSession(), { user });
  assert.notInclude(items.get(SESSION_STORAGE_KEY), "relayUrl");
  answerWith(() => Response.json({ session: {}, user }));
  await auth.port.getSession();
  assert.deepStrictEqual(JSON.parse(items.get(SESSION_STORAGE_KEY)!), {
    token: "older",
    user,
    relayUrl: "https://cloud.example.com",
  });
});

it("redeems a provider's one-time code, and stores nothing for a refused one", async () => {
  const { auth, items, requests, answerWith } = makeHarness();
  answerWith(() => Response.json({ message: "Invalid or expired token." }, { status: 404 }));
  assert.strictEqual(
    (await auth.signInWithCode(code).catch((e) => e)).message,
    "Invalid or expired token.",
  );
  assert.strictEqual(items.size, 0);

  answerWith(() => Response.json({ token: "raw", user }, { headers: { "set-auth-token": "s" } }));
  await auth.signInWithCode(code);
  const { path, init } = requests.at(-1)!;
  assert.strictEqual(path, "/api/auth/electron/token");
  assert.deepStrictEqual(JSON.parse(String(init.body)), code);
  assert.isTrue(items.has(SESSION_STORAGE_KEY));
});

it("invites with the account token and repeats the cloud's own refusal", async () => {
  const { auth, requests, answerWith, signIn } = makeHarness();
  await signIn();
  const answers = [
    () => Response.json({ token: "jwt" }),
    () => Response.json({ detail: "Already a member." }, { status: 409 }),
  ];
  answerWith(() => answers.shift()!());
  const error = await auth
    .inviteMember("org-1", { email: "grace@example.com", role: "member" })
    .catch((e) => e);
  assert.strictEqual(error.message, "Already a member.");
  const { path, init } = requests.at(-1)!;
  assert.strictEqual(path, "/v1/admin/orgs/org-1/invitations");
  assert.strictEqual(new Headers(init.headers).get("authorization"), "Bearer jwt");
});

it("keeps the account through an outage, and drops it once the server ends the session", async () => {
  const { auth, items, answerWith, signIn } = makeHarness();
  await signIn();
  let changes = 0;
  auth.port.subscribe(() => {
    changes += 1;
  });

  for (const outage of [offline, () => new Response("Bad gateway", { status: 502 })]) {
    answerWith(outage);
    assert.deepStrictEqual(await auth.port.getSession(), { user });
    assert.strictEqual((await auth.port.getJwt().catch((e) => e))._tag, "CloudAuthError");
  }
  assert.isTrue(items.has(SESSION_STORAGE_KEY));

  answerWith(() => Response.json({}, { status: 401 }));
  assert.isNull(await auth.port.getJwt());
  assert.strictEqual(changes, 1);
  assert.isNull(await auth.port.getSession());
});

it("signs this device out while the server is unreachable", async () => {
  const { auth, items, answerWith, signIn } = makeHarness();
  await signIn();
  answerWith(offline);
  await auth.signOut();
  assert.strictEqual(items.size, 0);
});
