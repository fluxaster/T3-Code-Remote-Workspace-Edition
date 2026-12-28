import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Headers, HttpClient, HttpClientError } from "effect/http";

import * as HttpObservability from "./httpObservability.ts";

describe("httpObservability", () => {
  it("redacts the userinfo and every query value of a configured URL", () => {
    assert.strictEqual(
      HttpObservability.redactConfiguredUrl(
        "https://user:pass@collector.example/v1/traces?tenant=a&auth=secret#x",
      ),
      "https://REDACTED:REDACTED@collector.example/v1/traces?tenant=REDACTED&auth=REDACTED#x",
    );
    assert.strictEqual(
      HttpObservability.redactConfiguredUrl("http://localhost:4318/v1/traces"),
      "http://localhost:4318/v1/traces",
    );
  });

  it.effect("redacts all Doubao credential headers from HTTP diagnostics", () =>
    Effect.gen(function* () {
      const marker = "example-credential-for-log-check";
      const headers = Headers.fromInput({
        "X-Api-Key": marker,
        "X-Api-App-Key": marker,
        "X-Api-App-Id": marker,
        "X-Api-Access-Key": marker,
        "X-Request-Id": "diagnostic-request-id",
      });
      const log = JSON.stringify(Headers.redact(headers, yield* Headers.CurrentRedactedNames));
      assert.notInclude(log, marker);
      assert.include(log, "diagnostic-request-id");
    }).pipe(Effect.provide(HttpObservability.layer)),
  );

  it.effect("keeps any query value out of the errors of a request it wraps", () =>
    Effect.gen(function* () {
      const client = HttpClient.make((request) =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request }),
          }),
        ),
      );
      const error = yield* client
        .post("https://collector.example/v1/traces?auth=secret")
        .pipe(HttpObservability.redactingEveryUrlParam, Effect.flip);
      assert.include(error.message, "collector.example/v1/traces");
      assert.notInclude(error.message, "secret");
    }),
  );
});
