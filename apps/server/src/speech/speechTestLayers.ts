import { EMPTY_SPEECH_SYNTHESIS_CATALOG } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as LocalSpeechSynthesis from "./LocalSpeechSynthesis.ts";

const emptyCatalog = Effect.fn("test.local.emptyCatalog")(() =>
  Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG),
);

export const makeLocalSpeechSynthesis = (
  overrides: Partial<LocalSpeechSynthesis.LocalSpeechSynthesis["Service"]> = {},
) =>
  Layer.succeed(
    LocalSpeechSynthesis.LocalSpeechSynthesis,
    LocalSpeechSynthesis.LocalSpeechSynthesis.of({
      catalog: Effect.succeed(EMPTY_SPEECH_SYNTHESIS_CATALOG),
      download: emptyCatalog,
      cancel: emptyCatalog,
      prepare: Effect.fn("test.local.prepare")(() => Effect.void),
      link: emptyCatalog,
      remove: emptyCatalog,
      stream: () => Stream.empty,
      wordTiming: Effect.undefined,
      align: Effect.fn("test.local.align")(() => Effect.succeed([])),
      ...overrides,
    }),
  );
