import { EnvironmentId } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  deadlineStore,
  minuteTick,
  recordServerClock,
  secondTick,
  toServerClock,
  usageLimitsClock,
} from "./clock.ts";

describe("deadlineStore", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("flips once at the deadline and notifies every subscriber from one timer", () => {
    vi.useFakeTimers({ now: 10_000 });
    const store = deadlineStore(10_500);
    const first = vi.fn();
    const second = vi.fn();
    const unsubscribeFirst = store.subscribe(first);
    const unsubscribeSecond = deadlineStore(10_500).subscribe(second);
    expect(vi.getTimerCount()).toBe(1);
    expect(store.getSnapshot()).toBe(false);

    vi.advanceTimersByTime(499);
    expect(store.getSnapshot()).toBe(false);
    vi.advanceTimersByTime(1);
    expect(store.getSnapshot()).toBe(true);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    unsubscribeFirst();
    unsubscribeSecond();
  });
});

it("shares one timer and publishes the same intra-minute time to both usage views", () => {
  vi.useFakeTimers({ now: 0 });
  const details = vi.fn();
  const overview = vi.fn();
  const stopDetails = usageLimitsClock.subscribe(details);
  const stopOverview = usageLimitsClock.subscribe(overview);
  const stopMinute = minuteTick.subscribe(vi.fn());
  try {
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(46_000);
    usageLimitsClock.refresh();
    expect(usageLimitsClock.getSnapshot()).toBe(46_000);
    expect(details).toHaveBeenCalledOnce();
    expect(overview).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(14_000);
    expect(usageLimitsClock.getSnapshot()).toBe(60_000);
    expect(minuteTick.getSnapshot()).toBe("1970-01-01T00:01");
  } finally {
    stopMinute();
    stopDetails();
    stopOverview();
    vi.useRealTimers();
  }
});

describe("secondTick", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("advances on wall-clock second boundaries", () => {
    vi.useFakeTimers({ now: 5_250 });
    const listener = vi.fn();
    const unsubscribe = secondTick.subscribe(listener);
    expect(secondTick.getSnapshot()).toBe(5_000);
    vi.advanceTimersByTime(749);
    expect(listener).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(secondTick.getSnapshot()).toBe(6_000);
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("server clock", () => {
  const HOUR = 3_600_000;

  it("counts from a host clock running ahead, minus only the reply's latency", () => {
    const environmentId = EnvironmentId.make("ahead");
    recordServerClock(environmentId, {
      serverTimeMs: HOUR + 1_000,
      requestedAtMs: 900,
      receivedAtMs: 1_050,
    });
    expect(toServerClock(environmentId, 2_050)).toBe(HOUR + 2_000);
  });

  it("counts from a host clock running behind, minus only the request's latency", () => {
    const environmentId = EnvironmentId.make("behind");
    recordServerClock(environmentId, {
      serverTimeMs: 1_000,
      requestedAtMs: HOUR + 900,
      receivedAtMs: HOUR + 1_050,
    });
    expect(toServerClock(environmentId, HOUR + 1_900)).toBe(2_000);
  });
});
