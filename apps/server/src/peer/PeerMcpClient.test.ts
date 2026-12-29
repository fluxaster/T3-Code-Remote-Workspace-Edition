import { NodeHttpServer } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";

const Result = Schema.Struct({ modes: Schema.String });
const toolkit = Toolkit.make(
  Tool.make("probe", {
    description: "Returns this request's mode limits.",
    success: Result,
    dependencies: [McpInvocationContext.McpInvocationContext],
  }),
  Tool.make("hold", {
    description: "Holds a tool request open.",
    success: Result,
    dependencies: [McpInvocationContext.McpInvocationContext],
  }),
);

const hereDescriptor = descriptorOf("environment-a", "A");
const layerHere = Layer.succeed(
  ServerEnvironment.ServerEnvironment,
  ServerEnvironment.ServerEnvironment.of({
    getEnvironmentId: Effect.succeed(hereDescriptor.environmentId),
    getDescriptor: Effect.succeed(hereDescriptor),
  }),
);

const layerFixedPeerLink = (
  box: ReturnType<typeof descriptorOf>,
  overrides: Partial<PeerLinks.PeerLinks["Service"]> = {},
) =>
  Layer.succeed(
    PeerLinks.PeerLinks,
    PeerLinks.PeerLinks.of({
      link: () => Effect.die("unused"),
      linkUnlessLinked: () => Effect.die("unused"),
      list: Effect.succeed([]),
      names: Effect.succeed([]),
      get: () => Effect.succeedNone,
      unlink: () => Effect.die("unused"),
      resolve: () =>
        Effect.succeed({
          link: {
            environmentId: box.environmentId,
            label: box.label,
            urls: ["https://peer.example"],
            access: "auto",
            linkedAt: DateTime.makeUnsafe(0),
            expiresAt: DateTime.makeUnsafe(1),
            lastReachedAt: null,
            lastError: null,
          },
          url: "https://peer.example",
          token: "fixture",
          capabilities: box.capabilities,
        }),
      recordOutcome: () => Effect.void,
      recordExpiry: () => Effect.void,
      ...overrides,
    }),
  );

/** One `probe` call to a linked peer at a remote address, answered by `http`. */
const probeThrough = Effect.fn(function* (
  http: HttpClient.HttpClient,
  links: Partial<PeerLinks.PeerLinks["Service"]> = {},
  timeoutMs?: number,
) {
  const box = descriptorOf("environment-box", "Box");
  const context = yield* Layer.build(
    PeerMcpClient.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(HttpClient.HttpClient, http),
          layerHere,
          layerFixedPeerLink(box, links),
        ),
      ),
    ),
  );
  return Context.get(context, PeerMcpClient.PeerMcpClient).call({
    environmentId: box.environmentId,
    tool: "probe",
    timeoutMs,
    arguments: {},
    limits: { runtimeMode: "approval-required", interactionMode: "plan" },
    success: Result,
  });
});

const probeResult = JSON.stringify({
  result: { content: [{ type: "text", text: '{"modes":"approval-required/plan"}' }] },
});

it.effect("reuses an initialized session before its first call finishes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const modes = McpInvocationContext.McpInvocationContext.pipe(
        Effect.map((scope) => {
          const ceiling = McpInvocationContext.clientModeCeiling(scope.client);
          return { modes: `${ceiling.runtimeMode}/${ceiling.interactionMode}` };
        }),
      );
      const handlers = McpToolAccess.toLayer(toolkit, {
        probe: McpToolAccess.reads(() => modes),
        hold: McpToolAccess.reads(() =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(modes),
          ),
        ),
      });
      const box = descriptorOf("environment-box", "Box");
      const b = yield* servePeer(box, McpHttpServer.toolkitRegistration(toolkit, handlers));
      const context = yield* Layer.build(
        layerLinkingEnvironment(descriptorOf("environment-a", "A")),
      );
      const links = Context.get(context, PeerLinks.PeerLinks);
      const client = Context.get(context, PeerMcpClient.PeerMcpClient);
      yield* linkTo(links, b);
      const held = yield* client
        .call({
          environmentId: box.environmentId,
          tool: "hold",
          arguments: {},
          limits: { runtimeMode: "full-access", interactionMode: "default" },
          success: Result,
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(entered);
      const before = (yield* Ref.get(b.bearers)).length;
      expect(
        yield* client.call({
          environmentId: box.environmentId,
          tool: "probe",
          arguments: {},
          limits: { runtimeMode: "approval-required", interactionMode: "plan" },
          success: Result,
        }),
      ).toEqual({ modes: "approval-required/plan" });
      // One tool POST; no second initialize or initialized notification.
      expect((yield* Ref.get(b.bearers)).length - before).toBe(1);
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(held)).toEqual({ modes: "auto/default" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps the expiry the peer answers with, so a used link outlives its first 30 days", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const handlers = McpToolAccess.toLayer(toolkit, {
        probe: McpToolAccess.reads(() => Effect.succeed({ modes: "" })),
        hold: McpToolAccess.reads(() => Effect.succeed({ modes: "" })),
      });
      const box = descriptorOf("environment-box", "Box");
      const b = yield* servePeer(box, McpHttpServer.toolkitRegistration(toolkit, handlers));
      const context = yield* Layer.build(
        layerLinkingEnvironment(descriptorOf("environment-a", "A")),
      );
      const links = Context.get(context, PeerLinks.PeerLinks);
      const client = Context.get(context, PeerMcpClient.PeerMcpClient);
      const linked = yield* linkTo(links, b);
      const day = 24 * 60 * 60 * 1000;
      const call = client.call({
        environmentId: box.environmentId,
        tool: "probe",
        arguments: {},
        limits: { runtimeMode: "full-access", interactionMode: "default" },
        success: Result,
      });
      const storedExpiry = links
        .get(box.environmentId)
        .pipe(
          Effect.map((link) => (Option.isSome(link) ? link.value.expiresAt.epochMilliseconds : 0)),
        );
      const expiryThere = b.linkedSessions.pipe(
        Effect.map((sessions) => sessions[0]?.expiresAt.epochMilliseconds),
      );
      const linkedAt = linked.linkedAt.epochMilliseconds;
      expect(yield* storedExpiry).toBe(linkedAt + 30 * day);

      yield* TestClock.adjust("20 days");
      yield* call;
      expect(yield* expiryThere).toBe(linkedAt + 50 * day);
      expect(yield* storedExpiry).toBe(linkedAt + 50 * day);

      yield* TestClock.adjust("20 days");
      expect(yield* call).toEqual({ modes: "" });
      expect(yield* storedExpiry).toBe(linkedAt + 70 * day);

      // Idle for the whole window, the link expires on both sides.
      yield* TestClock.adjust("30 days");
      expect((yield* call.pipe(Effect.flip)).code).toBe("capability_denied");
      expect((yield* links.list)[0]?.status).toBe("expired");
      expect(yield* b.linkedSessions).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("renews a missing peer session once and reuses its replacement", () =>
  Effect.gen(function* () {
    const sessionHeaders: Array<string | undefined> = [];
    const statuses = [200, 202, 404, 200, 202, 200, 200, 200];
    const outcomes: Array<string | null> = [];
    const expiries: Array<string> = [];
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        const index = sessionHeaders.length;
        sessionHeaders.push(request.headers["mcp-session-id"]);
        const status = statuses[index];
        if (status === undefined) throw new Error("Unexpected retry");
        return HttpClientResponse.fromWeb(
          request,
          new Response(
            index === 7
              ? "{}"
              : index >= 5
                ? JSON.stringify({
                    result: {
                      content: [{ type: "text", text: '{"modes":"approval-required/plan"}' }],
                    },
                  })
                : "",
            {
              status,
              headers:
                index === 0
                  ? {
                      "mcp-session-id": "old",
                      [McpInvocationContext.LINK_EXPIRES_AT_HEADER]: "1970-01-02T00:00:00.000Z",
                    }
                  : index === 3
                    ? { "mcp-session-id": "renewed" }
                    : {},
            },
          ),
        );
      }),
    );
    const probe = yield* probeThrough(http, {
      recordOutcome: (_, outcome) => Effect.sync(() => outcomes.push(outcome.error)),
      recordExpiry: (_, expiresAt) =>
        Effect.sync(() => expiries.push(DateTime.formatIso(expiresAt))),
    });
    for (let call = 0; call < 2; call++) {
      expect(yield* probe).toEqual({ modes: "approval-required/plan" });
    }
    // An answer with neither a result nor an error is the link's problem, not the call's.
    const empty = yield* probe.pipe(Effect.flip);
    expect(outcomes).toEqual([null, null, empty.message]);
    // Only the handshake answered with an expiry, and it is kept.
    expect(expiries).toEqual(["1970-01-02T00:00:00.000Z"]);
    expect(sessionHeaders).toEqual([
      undefined,
      "old",
      "old",
      undefined,
      "renewed",
      "renewed",
      "renewed",
      "renewed",
    ]);
  }),
);

it.effect("bounds the session handshake, not a tool call that waits longer", () =>
  Effect.gen(function* () {
    const arrived = yield* Queue.unbounded<number>();
    const answer = yield* Deferred.make<void>();
    let requests = 0;
    const http = HttpClient.make((request) =>
      Effect.gen(function* () {
        const index = requests++;
        yield* Queue.offer(arrived, index);
        // The first initialize, then the next initialized notification, never answer;
        // the third session's tool call answers late.
        if (index === 0 || index === 2) return yield* Effect.never;
        if (index === 5) yield* Deferred.await(answer);
        return HttpClientResponse.fromWeb(
          request,
          new Response(index === 5 ? probeResult : "", {
            status: index === 4 ? 202 : 200,
            headers: { "mcp-session-id": "session" },
          }),
        );
      }),
    );
    const probe = yield* probeThrough(http);

    for (const requestsBeforeStall of [1, 2]) {
      const stalled = yield* probe.pipe(Effect.flip, Effect.forkScoped);
      yield* Queue.takeN(arrived, requestsBeforeStall);
      yield* TestClock.adjust(Duration.seconds(10));
      expect(yield* Fiber.join(stalled)).toMatchObject({
        code: "orchestration_error",
        message: PeerMcpClient.transportFailure.sessionNotStarted.message,
      });
    }

    const waiting = yield* Effect.forkScoped(probe);
    yield* Queue.takeN(arrived, 3);
    yield* TestClock.adjust(Duration.minutes(1));
    yield* Deferred.succeed(answer, undefined);
    expect(yield* Fiber.join(waiting)).toEqual({ modes: "approval-required/plan" });
  }),
);

/** Answers each request in order with a status, or drops the connection for "drop". */
const answering = (answers: ReadonlyArray<number | "drop">) => {
  let requests = 0;
  return HttpClient.make((request) => {
    const answer = answers[requests++];
    if (answer === undefined) return Effect.die("Unexpected retry");
    return answer === "drop"
      ? Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, cause: "ECONNRESET" }),
          }),
        )
      : Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response("", { status: answer, headers: { "mcp-session-id": "session" } }),
          ),
        );
  });
};

it.effect.each([
  {
    name: "a session that never starts",
    answers: ["drop"],
    says: [/did not start a session/, /The call did not run there/, /Retry once/],
  },
  {
    name: "a gateway error before the session starts",
    answers: [502],
    says: [/answered HTTP 502 instead of T3 Code/, /The call did not run there/, /Retry once/],
  },
  {
    name: "a reply lost after the tool request left",
    answers: [200, 202, "drop"],
    says: [/dropped before its reply arrived/, /may still have run there/, /Retry a read once/],
  },
  {
    name: "a tunnel timeout on the tool request",
    answers: [200, 202, 524],
    says: [/answered HTTP 524 instead of T3 Code/, /may still have run there/, /Retry a read once/],
  },
] as const)("tells the agent what failed and whether to retry: $name", (failure) =>
  Effect.gen(function* () {
    const outcomes: Array<string | null> = [];
    const probe = yield* probeThrough(answering(failure.answers), {
      recordOutcome: (_environmentId, outcome) => Effect.sync(() => outcomes.push(outcome.error)),
    });
    const failed = yield* Effect.flip(probe);
    // Still the code RemoteDelegation follows again, unlike a revoked or expired link.
    expect(failed.code).toBe("orchestration_error");
    const submitted = failure.answers.length === 3;
    expect(failed).toMatchObject({
      reasonCode: submitted ? "DELIVERY_UNCONFIRMED" : "TARGET_UNREACHABLE",
      commitState: submitted ? "unknown" : "not_submitted",
      retryable: !submitted,
    });
    for (const said of failure.says) expect(failed.message).toMatch(said);
    // A lost transport says nothing lasting about the link, so the listing stays clean.
    expect(outcomes).toEqual([]);
  }),
);

const withToolResponse = (respond: () => Effect.Effect<Response>) => {
  let count = 0;
  return HttpClient.make((request) =>
    Effect.gen(function* () {
      const index = count++;
      const response =
        index === 0
          ? new Response("", { headers: { "mcp-session-id": "test" } })
          : index === 1
            ? new Response(null, { status: 202 })
            : yield* respond();
      return HttpClientResponse.fromWeb(request, response);
    }),
  );
};

it.effect("matches the requested JSON-RPC id across fragmented SSE events before EOF", () =>
  Effect.gen(function* () {
    let cancelled = false;
    const http = withToolResponse(() =>
      Effect.sync(() => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            const data = [
              ": keep-alive\r\n\r\n",
              'event: message\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\n',
              'data: {"jsonrpc":"2.0","id":8,"result":{"otherProtocol":true}}\n\n',
              'data: {"jsonrpc":"2.0","id":31,"error":{"code":-32600,"message":"wrong"}}\n\n',
              'data: {"jsonrpc":"2.0","id":1,\r\ndata: "result":{"content":[],"structuredContent":{"modes":"plan"}}}\r\n\r\n',
            ].join("");
            for (const part of data.match(/.{1,9}/gs)!)
              controller.enqueue(new TextEncoder().encode(part));
          },
          cancel() {
            cancelled = true;
          },
        });
        return new Response(body, {
          headers: { "content-type": "text/event-stream; charset=utf-8" },
        });
      }),
    );
    expect(yield* yield* probeThrough(http)).toEqual({ modes: "plan" });
    expect(cancelled).toBe(true);
  }),
);

it.effect.each(["text/event-stream", "application/json"])(
  "a stalled %s body shares the time already spent resolving the link",
  (contentType) =>
    Effect.gen(function* () {
      const reading = yield* Deferred.make<void>();
      const resolveStarted = yield* Deferred.make<void>();
      const continueResolve = yield* Deferred.make<void>();
      const box = descriptorOf("environment-box", "Box");
      const link = Context.get(yield* Layer.build(layerFixedPeerLink(box)), PeerLinks.PeerLinks);
      const http = withToolResponse(() =>
        Deferred.succeed(reading, undefined).pipe(
          Effect.as(
            new Response(new ReadableStream<Uint8Array>({}), {
              headers: { "content-type": contentType },
            }),
          ),
        ),
      );
      const call = yield* probeThrough(
        http,
        {
          resolve: (id) =>
            Deferred.succeed(resolveStarted, undefined).pipe(
              Effect.andThen(Deferred.await(continueResolve)),
              Effect.andThen(link.resolve(id)),
            ),
        },
        30,
      );
      const waiting = yield* Effect.forkScoped(Effect.flip(call));
      yield* Deferred.await(resolveStarted);
      yield* TestClock.adjust(20);
      yield* Deferred.succeed(continueResolve, undefined);
      yield* Deferred.await(reading);
      yield* TestClock.adjust(10);
      expect(yield* Fiber.join(waiting)).toMatchObject({
        reasonCode: "DELIVERY_UNCONFIRMED",
        commitState: "unknown",
      });
    }),
);

it.effect("a deadline during link lookup records that the request was never submitted", () =>
  Effect.gen(function* () {
    const resolving = yield* Deferred.make<void>();
    const call = yield* probeThrough(
      withToolResponse(() => Effect.die("unexpected request")),
      {
        resolve: () => Deferred.succeed(resolving, undefined).pipe(Effect.andThen(Effect.never)),
      },
      30,
    );
    const waiting = yield* Effect.forkScoped(Effect.flip(call));
    yield* Deferred.await(resolving);
    yield* TestClock.adjust(30);
    expect(yield* Fiber.join(waiting)).toMatchObject({
      reasonCode: "TARGET_UNREACHABLE",
      commitState: "not_submitted",
      stage: "link",
    });
  }),
);

it.effect("keeps an explicit peer quota failure, including the next retry time", () =>
  Effect.gen(function* () {
    const details = {
      code: "provider_unavailable",
      reasonCode: "QUOTA_EXHAUSTED",
      message: "No capacity",
      stage: "provider",
      commitState: "accepted",
      retryable: false,
      retryAfterMs: 321,
      resetAt: "2026-12-31T00:00:00.000Z",
    };
    const http = withToolResponse(() =>
      Effect.succeed(
        Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: { isError: true, content: [], structuredContent: details },
        }),
      ),
    );
    expect(yield* Effect.flip(yield* probeThrough(http))).toMatchObject(details);
    const limited = withToolResponse(() =>
      Effect.succeed(
        new Response(null, {
          status: 429,
          headers: { "retry-after": "7" },
        }),
      ),
    );
    expect(yield* Effect.flip(yield* probeThrough(limited))).toMatchObject({
      reasonCode: "RATE_LIMITED",
      retryAfterMs: 7000,
      commitState: "not_submitted",
    });
  }),
);

it.live("a 30 ms tool deadline closes a real HTTP response that stalls after sending headers", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const closed = yield* Deferred.make<void>();
      let posts = 0;
      const server = yield* HttpServer.serve(
        Effect.sync(() => {
          posts++;
          if (posts === 1)
            return HttpServerResponse.text("{}", { headers: { "mcp-session-id": "local-test" } });
          if (posts === 2) return HttpServerResponse.empty({ status: 202 });
          if (posts === 3)
            return HttpServerResponse.text(probeResult, { contentType: "application/json" });
          const stalled = Stream.make(new TextEncoder().encode('{"jsonrpc":"2.0","id":2,')).pipe(
            Stream.tap(() => Deferred.succeed(started, undefined)),
            Stream.concat(Stream.never),
            Stream.ensuring(Deferred.succeed(closed, undefined)),
          );
          return HttpServerResponse.stream(stalled, { contentType: "application/json" });
        }),
      ).pipe(Layer.provideMerge(NodeHttpServer.layerTest), Layer.build);
      const address = Context.get(server, HttpServer.HttpServer).address;
      if (address._tag === "UnixPathAddress")
        return yield* Effect.die("Expected a TCP test server.");
      const box = descriptorOf("environment-timeout", "Test");
      const fixed = Context.get(yield* Layer.build(layerFixedPeerLink(box)), PeerLinks.PeerLinks);
      const context = yield* PeerMcpClient.layer.pipe(
        Layer.provide(layerHere),
        Layer.provide(
          layerFixedPeerLink(box, {
            resolve: (id) =>
              fixed.resolve(id).pipe(
                Effect.map((link) => ({
                  ...link,
                  url: `http://127.0.0.1:${address.port}`,
                })),
              ),
          }),
        ),
        Layer.provide(FetchHttpClient.layer),
        Layer.build,
      );
      const client = Context.get(context, PeerMcpClient.PeerMcpClient);
      const call = (timeoutMs: number) =>
        client.call({
          environmentId: box.environmentId,
          tool: "t3_thread_wait",
          arguments: { timeoutMs },
          limits: { runtimeMode: "auto", interactionMode: "default" },
          success: Result,
        });
      yield* call(5000);
      const error = yield* call(30).pipe(Effect.flip, Effect.timeout(Duration.millis(600)));
      expect(yield* Deferred.isDone(started)).toBe(true);
      expect(error).toMatchObject({ reasonCode: "DELIVERY_UNCONFIRMED", commitState: "unknown" });
      yield* Deferred.await(closed).pipe(Effect.timeout(Duration.seconds(1)));
      expect(posts).toBe(4);
    }),
  ),
);
