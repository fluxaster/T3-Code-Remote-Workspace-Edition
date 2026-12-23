import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as AnalyticsService from "./AnalyticsService.ts";

it.layer(AnalyticsService.layer)("AnalyticsService (disabled in Remote Workspace Edition)", (it) => {
  it.effect("drops all events and owner hashes without network or disk side effects", () =>
    Effect.gen(function* () {
      const analytics = yield* AnalyticsService.AnalyticsService;
      const recorded = yield* analytics.record("test.event", { foo: "bar" });
      assert.isFalse(recorded);
      yield* analytics.recordOwners([{ source: "device", ownerId: "abc" }], "client");
      yield* analytics.flush;
    }),
  );
});
