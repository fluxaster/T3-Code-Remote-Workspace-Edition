import {
  type EnvironmentId,
  OrchestratorMcpFailure,
  type ProviderInteractionMode,
  type OrchestrationV2LinkedSender,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Sse from "effect/encoding/Sse";
import * as Stream from "effect/Stream";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { decodePeerRefusal, linkFailure, peerFailure } from "./PeerErrorMapper.ts";
import * as PeerLinks from "./PeerLinks.ts";

/** The only MCP protocol version a T3 Code `/mcp` registers. */
const PROTOCOL_VERSION = "2025-06-18";

/** A title can be any length; the header carrying it stays well under HTTP header limits. */
const SENDER_TITLE_MAX_LENGTH = 200;

/** The limits a call carries to the peer: the calling agent's modes here. */
export interface PeerCallLimits {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

/**
 * Calls a linked environment's T3 MCP tools as this environment's outside
 * agent. Each call carries the calling agent's limits in `T3-Mode-Limit`, so
 * the peer enforces the narrower of those and the link's own access.
 */
export class PeerMcpClient extends Context.Service<
  PeerMcpClient,
  {
    /** Calls `tool` on the peer and decodes its structured result with `success`. */
    readonly call: <S extends Schema.Decoder<unknown>>(input: {
      readonly environmentId: EnvironmentId;
      readonly tool: string;
      readonly arguments: Record<string, unknown>;
      readonly limits: PeerCallLimits;
      /** End-to-end budget, including discovery, handshake and reading the body. */
      readonly timeoutMs?: number | undefined;
      readonly questionCursor?: string | undefined;
      /** The thread here the call is made for, sent as `T3-Sender-Thread`. */
      readonly sender?: OrchestrationV2LinkedSender;
      readonly success: S;
    }) => Effect.Effect<S["Type"], OrchestratorMcpFailure>;
  }
>()("t3/peer/PeerMcpClient") {}

const ToolCallResponse = Schema.Struct({
  id: Schema.optional(Schema.Unknown),
  jsonrpc: Schema.optional(Schema.String),
  result: Schema.optional(
    Schema.Struct({
      content: Schema.Array(
        Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) }),
      ),
      structuredContent: Schema.optional(Schema.Unknown),
      isError: Schema.optional(Schema.Boolean),
    }),
  ),
  error: Schema.optional(
    Schema.Struct({
      code: Schema.Number,
      message: Schema.String,
      data: Schema.optional(Schema.Unknown),
    }),
  ),
});
const decodeToolCallResponse = Schema.decodeEffect(Schema.fromJsonString(ToolCallResponse));
const decodeEventEnvelope = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optional(Schema.Unknown),
      error: Schema.optional(Schema.Unknown),
      result: Schema.optional(Schema.Unknown),
    }),
  ),
);
const decodeEventResult = Schema.decodeUnknownEffect(ToolCallResponse);
const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

const NOTHING_SENT =
  "The call did not run there. Retry once in a moment; if it fails again, tell the user instead of retrying.";
const OUTCOME_UNKNOWN =
  "The call may still have run there. Retry a read once. Do not repeat a send or launch unless reading there shows it did not arrive; if you cannot tell, tell the user the outcome is unknown.";

/**
 * A lost transport, as the agent that asked hears it: what kind of failure it
 * was, whether the call can have run there, and whether to retry.
 */
export const transportFailure = {
  /** No address answered as this peer, so the token never left. */
  unreachable: (didNotAnswer: string) =>
    new OrchestratorMcpFailure({
      reasonCode: "TARGET_UNREACHABLE",
      stage: "link",
      commitState: "not_submitted",
      retryable: true,
      code: "orchestration_error",
      message: `${didNotAnswer} It may be offline or asleep, or its address may have changed, and the call did not run there. Retrying right away rarely helps: go on with other work and try again later, or tell the user it is unreachable.`,
    }),
  /** The peer answered the reachability check, then no session started. */
  sessionNotStarted: new OrchestratorMcpFailure({
    reasonCode: "TARGET_UNREACHABLE",
    stage: "initialize",
    commitState: "not_submitted",
    retryable: true,
    code: "orchestration_error",
    message: `The linked environment answered a reachability check, then did not start a session. It may be waking up or restarting. ${NOTHING_SENT}`,
  }),
  /** The tool request left and no reply came back. */
  replyLost: new OrchestratorMcpFailure({
    reasonCode: "DELIVERY_UNCONFIRMED",
    stage: "response",
    commitState: "unknown",
    retryable: false,
    code: "orchestration_error",
    message: `The connection to the linked environment dropped before its reply arrived. ${OUTCOME_UNKNOWN}`,
  }),
  /** A 5xx is mostly a tunnel or proxy speaking for a peer behind it, such as Cloudflare's 524. */
  gateway: (status: number, toolRequestSent: boolean) =>
    new OrchestratorMcpFailure({
      reasonCode: toolRequestSent ? "DELIVERY_UNCONFIRMED" : "TARGET_UNREACHABLE",
      stage: "gateway",
      commitState: toolRequestSent ? "unknown" : "not_submitted",
      retryable: !toolRequestSent,
      code: "orchestration_error",
      message: `The linked environment's address answered HTTP ${status} instead of T3 Code. That is usually a tunnel or proxy in front of it reporting that T3 Code there is down, restarting, or took too long. ${toolRequestSent ? OUTCOME_UNKNOWN : NOTHING_SENT}`,
    }),
};

/** The handshake's own transport failure, kept apart from one after the tool request left. */
class PeerSessionNotStarted extends Schema.TaggedError<PeerSessionNotStarted>()(
  "PeerSessionNotStarted",
  { cause: Schema.Defect() },
) {}

/** A 5xx from the peer's address, which says nothing lasting about the link. */
class PeerGatewayError extends Schema.TaggedError<PeerGatewayError>()("PeerGatewayError", {
  status: Schema.Number,
  toolRequestSent: Schema.Boolean,
}) {}

/** A peer whose links are off, by policy or an older one's Labs beta. Not final: a task there resumes once they are on. */
const linkedEnvironmentsOffThere = new OrchestratorMcpFailure({
  reasonCode: "PERMISSION_ESCALATION_BLOCKED",
  stage: "link",
  commitState: "not_submitted",
  retryable: false,
  code: "orchestration_error",
  message:
    "The linked environment has linked environments turned off, by its organization's policy or, on an older version, in its Settings → Labs.",
});

const invalidResponse = peerFailure(
  "The linked environment answered in an unexpected shape.",
  "DELIVERY_UNCONFIRMED",
  "response",
  "unknown",
  false,
);

// A notification or another request's response can precede ours on a stream that never closes.
const readResponse = Effect.fn("PeerMcpClient.readResponse")(function* (
  response: HttpClientResponse.HttpClientResponse,
  id: number,
) {
  if (!response.headers["content-type"]?.toLowerCase().includes("text/event-stream")) {
    const body = yield* decodeToolCallResponse(yield* response.text).pipe(
      Effect.mapError(() => invalidResponse),
    );
    if (body.id !== id && (body.id !== undefined || body.jsonrpc !== undefined))
      return yield* invalidResponse;
    return body;
  }
  const match = yield* response.stream.pipe(
    Stream.decodeText,
    Stream.pipeThroughChannel(Sse.decode()),
    Stream.filter((event) => event.data.length > 0),
    Stream.mapEffect((event) => decodeEventEnvelope(event.data)),
    Stream.filter(
      (body) => body.id === id && (body.error !== undefined || body.result !== undefined),
    ),
    Stream.mapEffect((body) => decodeEventResult(body)),
    Stream.runHead,
    Effect.mapError((error) => (error._tag === "HttpClientError" ? error : invalidResponse)),
  );
  if (Option.isNone(match)) return yield* transportFailure.replyLost;
  return match.value;
});

const httpFailure = Effect.fn("PeerMcpClient.httpFailure")(function* (
  response: HttpClientResponse.HttpClientResponse,
  stage: "initialize" | "tool",
) {
  const { status, headers } = response;
  if (status === 401)
    return peerFailure(
      "The linked environment no longer accepts this link. It may have been revoked there; link it again.",
      "AUTH_UNAUTHENTICATED",
      stage,
      "not_submitted",
      false,
      "capability_denied",
    );
  if (status === 403) return linkedEnvironmentsOffThere;
  const message =
    stage === "initialize"
      ? `The linked environment refused to start an MCP session (HTTP ${status}).`
      : `The linked environment answered HTTP ${status}.`;
  if (status === 429 || status === 402) {
    const retry = headers["retry-after"];
    const reset =
      retry === undefined || /^\d+$/.test(retry)
        ? undefined
        : Option.getOrUndefined(DateTime.make(retry));
    const retryAfterMs =
      reset === undefined
        ? Number(retry) * 1000
        : Math.max(0, reset.epochMilliseconds - (yield* DateTime.now).epochMilliseconds);
    return new OrchestratorMcpFailure({
      code: "orchestration_error",
      message,
      stage,
      commitState: "not_submitted",
      reasonCode: status === 429 ? "RATE_LIMITED" : "QUOTA_EXHAUSTED",
      retryable: status === 429,
      ...(reset === undefined ? {} : { resetAt: DateTime.formatIso(reset) }),
      ...(Number.isSafeInteger(retryAfterMs) && retryAfterMs >= 0 ? { retryAfterMs } : {}),
    });
  }
  return stage === "initialize"
    ? peerFailure(message, "TARGET_UNREACHABLE", stage, "not_submitted", true)
    : peerFailure(message, "DELIVERY_UNCONFIRMED", stage, "unknown", false);
});

type Delivery = { stage: "link" | "initialize" | "tool" };

const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);
  const environment = yield* ServerEnvironment.ServerEnvironment;
  // One MCP session per peer and address, reused across calls. The peer keeps
  // sessions in memory, so a restart there answers 404 and we start a new one.
  const sessions = yield* Ref.make<ReadonlyMap<string, string>>(new Map());

  const post = (url: string, token: string, body: unknown, headers: Record<string, string>) =>
    httpClient.execute(
      HttpClientRequest.post(`${url}/mcp`).pipe(
        HttpClientRequest.setHeaders({
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
          ...headers,
        }),
        HttpClientRequest.setBody(HttpBody.text(JSON.stringify(body), "application/json")),
      ),
    );

  // A peer that renews a used link says when it now ends; one that does not sends nothing.
  const recordLinkExpiry = (
    link: PeerLinks.ResolvedPeerLink["link"],
    headers: Readonly<Record<string, string>>,
  ) =>
    Option.match(
      Option.filter(
        Option.flatMap(
          Option.fromNullishOr(headers[McpInvocationContext.LINK_EXPIRES_AT_HEADER]),
          DateTime.make,
        ),
        (expiresAt) => !DateTime.Equivalence(expiresAt, link.expiresAt),
      ),
      {
        onNone: () => Effect.void,
        onSome: (expiresAt) => links.recordExpiry(link.environmentId, expiresAt),
      },
    );

  const openSession = Effect.fn("PeerMcpClient.openSession")(
    function* (
      { link, url, token }: PeerLinks.ResolvedPeerLink,
      limitHeader: Record<string, string>,
    ) {
      const initialized = yield* post(
        url,
        token,
        {
          jsonrpc: "2.0",
          id: 0,
          method: "initialize",
          params: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: "t3code-peer", version: "1" },
          },
        },
        limitHeader,
      );
      const sessionId = initialized.headers["mcp-session-id"];
      if (initialized.status >= 500) {
        return yield* new PeerGatewayError({ status: initialized.status, toolRequestSent: false });
      }
      if (initialized.status !== 200 || sessionId === undefined) {
        return yield* yield* httpFailure(initialized, "initialize");
      }
      yield* recordLinkExpiry(link, initialized.headers);
      const notified = yield* post(
        url,
        token,
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { ...limitHeader, "mcp-session-id": sessionId, "mcp-protocol-version": PROTOCOL_VERSION },
      );
      if (notified.status >= 500) {
        return yield* new PeerGatewayError({ status: notified.status, toolRequestSent: false });
      }
      if (notified.status < 200 || notified.status >= 300) {
        return yield* yield* httpFailure(notified, "initialize");
      }
      return sessionId;
    },
    // A stalled handshake has a shorter budget than a long-running tool.
    (effect, { url }) =>
      effect.pipe(
        Effect.scoped,
        Effect.timeout(PeerLinks.probeTimeout(url)),
        Effect.catchTags({
          HttpClientError: (cause) => Effect.fail(new PeerSessionNotStarted({ cause })),
          TimeoutError: (cause) => Effect.fail(new PeerSessionNotStarted({ cause })),
        }),
      ),
  );

  let nextRequestId = 1;
  const request = Effect.fn("PeerMcpClient.call")(
    function* <S extends Schema.Decoder<unknown>>(
      input: Parameters<PeerMcpClient["Service"]["call"]>[0] & { readonly success: S },
      delivery: Delivery,
    ) {
      const resolved = yield* links.resolve(input.environmentId);
      delivery.stage = "initialize";
      const limitHeader = {
        [McpInvocationContext.MODE_LIMIT_HEADER]: `${input.limits.runtimeMode}/${input.limits.interactionMode}`,
      };
      const senderHeader =
        input.sender === undefined
          ? {}
          : {
              [McpInvocationContext.SENDER_THREAD_HEADER]: [
                input.sender.environmentId,
                input.sender.threadId,
                // Whole code points, so a cut never leaves half an emoji for encodeURIComponent.
                Array.from(input.sender.title).slice(0, SENDER_TITLE_MAX_LENGTH).join(""),
              ]
                // encodeURIComponent throws on an unpaired surrogate, which a title can hold.
                .map((part) => encodeURIComponent(part.toWellFormed()))
                .join("/"),
            };
      // The peer keeps the name this environment paired with; this one follows a rename.
      const labelHeader = {
        [McpInvocationContext.LINK_LABEL_HEADER]: encodeURIComponent(
          `${PeerLinks.LINK_CLIENT_NAME_PREFIX}${(yield* environment.getDescriptor).label}`.toWellFormed(),
        ),
      };
      const sessionKey = `${input.environmentId} ${resolved.link.linkedAt.epochMilliseconds} ${resolved.url}`;
      const id = nextRequestId++;
      const callOnce = (sessionId: string) => {
        delivery.stage = "tool";
        return post(
          resolved.url,
          resolved.token,
          {
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: { name: input.tool, arguments: input.arguments },
          },
          {
            ...limitHeader,
            ...senderHeader,
            ...(input.questionCursor === undefined
              ? {}
              : { [McpInvocationContext.QUESTION_CURSOR_HEADER]: input.questionCursor }),
            ...labelHeader,
            "mcp-session-id": sessionId,
            "mcp-protocol-version": PROTOCOL_VERSION,
          },
        );
      };
      const existing = (yield* Ref.get(sessions)).get(sessionKey);
      const sessionId = existing ?? (yield* openSession(resolved, limitHeader));
      // The initialized session outlives a tool request, including a long wait or cancellation.
      if (existing === undefined) {
        yield* Ref.update(sessions, (current) => new Map(current).set(sessionKey, sessionId));
      }
      let response = yield* callOnce(sessionId);
      if (response.status === 404) {
        delivery.stage = "initialize";
        const renewed = yield* openSession(resolved, limitHeader);
        yield* Ref.update(sessions, (current) => new Map(current).set(sessionKey, renewed));
        response = yield* callOnce(renewed);
      }
      if (response.status >= 500) {
        return yield* new PeerGatewayError({ status: response.status, toolRequestSent: true });
      }
      if (response.status !== 200) {
        return yield* yield* httpFailure(response, "tool");
      }
      yield* recordLinkExpiry(resolved.link, response.headers);
      const body = yield* readResponse(response, id);
      if (body.error !== undefined) {
        return Result.fail(decodePeerRefusal(body.error.data, body.error.message, body.error.code));
      }
      if (body.result === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "The linked environment returned no result.",
          reasonCode: "DELIVERY_UNCONFIRMED",
          stage: "response",
          commitState: "unknown",
          retryable: false,
        });
      }
      const text = body.result.content.map((part) => part.text ?? "").join("");
      if (body.result.isError === true) {
        return Result.fail(decodePeerRefusal(body.result.structuredContent, text));
      }
      const success = input.success;
      const content =
        body.result.structuredContent === undefined
          ? decodeJson(text)
          : Effect.succeed(body.result.structuredContent);
      return yield* content.pipe(
        Effect.flatMap(Schema.decodeEffect(success)),
        Effect.map(Result.succeed),
        Effect.mapError(
          () =>
            // oxlint-disable-next-line t3code/require-error-cause -- MCP wire failure with no cause field; the peer's malformed answer is not relayed to the agent
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              reasonCode: "DELIVERY_UNCONFIRMED",
              stage: "decode",
              commitState: "unknown",
              retryable: false,
              message:
                "The linked environment's answer did not match this version. Update both environments.",
            }),
        ),
      );
    },
    (effect, input) =>
      effect.pipe(
        Effect.tapError((error) =>
          // Listing checks again whether the peer answers, so a stored
          // "did not answer" would only outlast the peer waking up.
          error._tag === "HttpClientError" ||
          error._tag === "PeerSessionNotStarted" ||
          error._tag === "PeerGatewayError" ||
          (error._tag === "PeerLinkError" && error.reason === "unreachable")
            ? Effect.void
            : links.recordOutcome(input.environmentId, { error: error.message }),
        ),
        // A refusal is still an answer: the link works, so only this call fails.
        Effect.tap(() => links.recordOutcome(input.environmentId, { error: null })),
        Effect.catchTags({
          PeerLinkError: (error) =>
            Effect.fail(
              error.reason === "unreachable"
                ? transportFailure.unreachable(error.message)
                : linkFailure(error),
            ),
          PeerSessionNotStarted: () => Effect.fail(transportFailure.sessionNotStarted),
          PeerGatewayError: (error) =>
            Effect.fail(transportFailure.gateway(error.status, error.toolRequestSent)),
          // Past the handshake, so the tool request left before the transport dropped.
          HttpClientError: () => Effect.fail(transportFailure.replyLost),
        }),
        Effect.flatMap(Effect.fromResult),
      ),
  );

  const call: PeerMcpClient["Service"]["call"] = (input) =>
    Effect.suspend(() => {
      const delivery: Delivery = { stage: "link" };
      const requested = input.timeoutMs ?? input.arguments.timeoutMs;
      const budget =
        typeof requested === "number" && Number.isFinite(requested)
          ? Math.max(1, requested)
          : 120_000;
      return request(input, delivery).pipe(
        Effect.scoped,
        Effect.timeoutOrElse({
          duration: Duration.millis(budget),
          orElse: () => {
            switch (delivery.stage) {
              case "link":
                return Effect.fail(
                  transportFailure.unreachable("The linked environment did not respond in time."),
                );
              case "initialize":
                return Effect.fail(transportFailure.sessionNotStarted);
              case "tool":
                return Effect.fail(transportFailure.replyLost);
            }
          },
        }),
      );
    });

  return PeerMcpClient.of({ call });
});

export const layer = Layer.effect(PeerMcpClient, make);
