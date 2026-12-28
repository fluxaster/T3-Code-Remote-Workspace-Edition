import { CloudSpeechApiKey, isSecretReference, type SettingsSecretValue } from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";

const isApiKey = Schema.is(CloudSpeechApiKey);

export const makeSpeechKeyResolver = Effect.gen(function* () {
  const resolver = yield* SecretResolver.SecretResolver;
  return Effect.fn("CloudSpeech.resolveKey")(function* <E>(
    source: SettingsSecretValue | undefined,
    failure: (reason: "missing-key" | "unreadable-key", cause?: unknown) => E,
  ) {
    if (!source) return yield* Effect.fail(failure("missing-key"));
    if (isSecretReference(source)) yield* resolver.invalidate([source]);
    const key = yield* requireSettingsSecret(resolver, source).pipe(
      Effect.mapError((cause) => failure("unreadable-key", cause)),
    );
    if (!isApiKey(key)) return yield* Effect.fail(failure("unreadable-key"));
    return key;
  });
});
