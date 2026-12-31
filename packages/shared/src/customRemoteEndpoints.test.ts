import { describe, expect, it } from "vite-plus/test";

import {
  normalizeCustomRemoteEndpointUrl,
  normalizeCustomRemoteEndpointUrls,
  parseCustomRemoteEndpointsInput,
} from "./customRemoteEndpoints.ts";

describe("customRemoteEndpoints", () => {
  it("normalizes direct IP HTTPS, domain HTTPS, HTTP, and WS URLs to origin", () => {
    expect(normalizeCustomRemoteEndpointUrl("https://203.0.113.10:52010/pair#token=abc")).toBe(
      "https://203.0.113.10:52010",
    );
    expect(normalizeCustomRemoteEndpointUrl("https://t3.example.com/")).toBe(
      "https://t3.example.com",
    );
    expect(normalizeCustomRemoteEndpointUrl("https://t3.example.com/path:0/test")).toBe(
      "https://t3.example.com",
    );
    expect(normalizeCustomRemoteEndpointUrl("http://203.0.113.10:8080/ws?foo=1")).toBe(
      "http://203.0.113.10:8080",
    );
    expect(normalizeCustomRemoteEndpointUrl("wss://203.0.113.10:52010/ws")).toBe(
      "https://203.0.113.10:52010",
    );
    expect(normalizeCustomRemoteEndpointUrl("ws://[2001:db8::1]:8443/")).toBe(
      "http://[2001:db8::1]:8443",
    );
  });

  it("enforces HTTPS/WSS only when requireHttps is enabled", () => {
    expect(
      normalizeCustomRemoteEndpointUrl("http://203.0.113.10:52010", { requireHttps: true }),
    ).toBeNull();
    expect(
      normalizeCustomRemoteEndpointUrl("ws://203.0.113.10:52010", { requireHttps: true }),
    ).toBeNull();
    expect(
      normalizeCustomRemoteEndpointUrl("wss://203.0.113.10:52010/ws", { requireHttps: true }),
    ).toBe("https://203.0.113.10:52010");
  });

  it("rejects loopback, wildcard, port 0, wildcard domains, credentials, and non-HTTP URLs", () => {
    expect(normalizeCustomRemoteEndpointUrl("")).toBeNull();
    expect(normalizeCustomRemoteEndpointUrl("not-a-url")).toBeNull();
    expect(normalizeCustomRemoteEndpointUrl("ftp://203.0.113.10")).toBeNull();
    expect(normalizeCustomRemoteEndpointUrl("https://user:pass@t3.example.com")).toBeNull();
    expect(normalizeCustomRemoteEndpointUrl("https://127.0.0.1:3773")).toBeNull();
    expect(normalizeCustomRemoteEndpointUrl("https://localhost:3773")).toBeNull();
    expect(normalizeCustomRemoteEndpointUrl("https://sub.localhost:3773")).toBeNull();
    expect(normalizeCustomRemoteEndpointUrl("https://[::1]:3773")).toBeNull();
    expect(normalizeCustomRemoteEndpointUrl("https://0.0.0.0:3773")).toBeNull();
    expect(normalizeCustomRemoteEndpointUrl("https://[::]:3773")).toBeNull();
    expect(normalizeCustomRemoteEndpointUrl("https://[::ffff:127.0.0.1]:3773")).toBeNull();
    expect(normalizeCustomRemoteEndpointUrl("https://t3.example.com:0")).toBeNull();
    expect(normalizeCustomRemoteEndpointUrl("https://*.example.com")).toBeNull();
  });

  it("deduplicates and caps normalized URLs", () => {
    expect(
      normalizeCustomRemoteEndpointUrls([
        "https://203.0.113.10:52010/",
        "https://203.0.113.10:52010/pair",
        "https://127.0.0.1:3773",
        "https://t3.example.com",
      ]),
    ).toEqual(["https://203.0.113.10:52010", "https://t3.example.com"]);
  });

  it("parses input and reports invalid entries and overflow entries explicitly", () => {
    expect(
      parseCustomRemoteEndpointsInput(
        "https://203.0.113.10:52010,\nhttps://t3.example.com/\nhttps://203.0.113.11:52010\nhttp://203.0.113.12:8080\nbad-url",
        { requireHttps: true, maxCount: 2 },
      ),
    ).toEqual({
      urls: ["https://203.0.113.10:52010", "https://t3.example.com"],
      invalidEntries: ["http://203.0.113.12:8080", "bad-url"],
      overflowEntries: ["https://203.0.113.11:52010"],
    });
  });
});
