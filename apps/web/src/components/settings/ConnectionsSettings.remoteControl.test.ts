import type { AdvertisedEndpoint } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  endpointDefaultPreferenceKey,
  isQrShareableEndpoint,
  resolveAdvertisedEndpointPairingUrl,
  selectPairingEndpoint,
  selectVisibleDesktopNetworkEndpoints,
} from "./ConnectionsSettings.logic";

const loopbackEndpoint: AdvertisedEndpoint = {
  id: "desktop-loopback:3773",
  label: "This machine",
  provider: { id: "desktop-core", label: "Desktop", kind: "core", isAddon: false },
  httpBaseUrl: "http://127.0.0.1:3773/",
  wsBaseUrl: "ws://127.0.0.1:3773/",
  reachability: "loopback",
  compatibility: { hostedHttpsApp: "mixed-content-blocked", desktopApp: "compatible" },
  source: "desktop-core",
  status: "available",
};

const lanEndpoint: AdvertisedEndpoint = {
  id: "desktop-lan:http://192.168.1.20:3773",
  label: "Local network",
  provider: { id: "desktop-core", label: "Desktop", kind: "core", isAddon: false },
  httpBaseUrl: "http://192.168.1.20:3773/",
  wsBaseUrl: "ws://192.168.1.20:3773/",
  reachability: "lan",
  compatibility: { hostedHttpsApp: "mixed-content-blocked", desktopApp: "compatible" },
  source: "desktop-core",
  status: "available",
  isDefault: true,
};

const manualIpHttpsEndpoint: AdvertisedEndpoint = {
  id: "manual:https://203.0.113.10:52010",
  label: "Custom HTTPS",
  provider: { id: "manual", label: "Manual", kind: "manual", isAddon: false },
  httpBaseUrl: "https://203.0.113.10:52010/",
  wsBaseUrl: "wss://203.0.113.10:52010/",
  reachability: "public",
  compatibility: { hostedHttpsApp: "compatible", desktopApp: "compatible" },
  source: "user",
  status: "unknown",
};

const tailscaleEndpoint: AdvertisedEndpoint = {
  id: "tailscale-magicdns:desktop.tail.ts.net",
  label: "Tailscale HTTPS",
  provider: { id: "tailscale", label: "Tailscale", kind: "private-network", isAddon: true },
  httpBaseUrl: "https://desktop.tail.ts.net/",
  wsBaseUrl: "wss://desktop.tail.ts.net/",
  reachability: "private-network",
  compatibility: { hostedHttpsApp: "compatible", desktopApp: "compatible" },
  source: "desktop-addon",
  status: "available",
};

describe("ConnectionsSettings self-hosted remote control pairing", () => {
  it("keeps manual relay endpoints visible and QR-shareable under default local-only mode", () => {
    const visible = selectVisibleDesktopNetworkEndpoints(
      [loopbackEndpoint, manualIpHttpsEndpoint],
      false,
    );
    expect(visible).toEqual([manualIpHttpsEndpoint]);
    expect(isQrShareableEndpoint(manualIpHttpsEndpoint)).toBe(true);

    const selected = selectPairingEndpoint(visible, null);
    expect(selected?.id).toBe(manualIpHttpsEndpoint.id);
    expect(resolveAdvertisedEndpointPairingUrl(selected!, "ABCD-EFGH-IJKL")).toBe(
      "https://203.0.113.10:52010/pair#token=ABCD-EFGH-IJKL",
    );
  });

  it("prefers manual relay endpoint over LAN isDefault unless user explicitly picks LAN or Tailscale", () => {
    const visible = selectVisibleDesktopNetworkEndpoints(
      [loopbackEndpoint, lanEndpoint, manualIpHttpsEndpoint, tailscaleEndpoint],
      true,
    );
    const allVisible = [...visible, tailscaleEndpoint];

    expect(selectPairingEndpoint(allVisible, null)?.id).toBe(manualIpHttpsEndpoint.id);
    expect(selectPairingEndpoint(allVisible, endpointDefaultPreferenceKey(lanEndpoint))?.id).toBe(
      lanEndpoint.id,
    );
    expect(
      selectPairingEndpoint(allVisible, endpointDefaultPreferenceKey(tailscaleEndpoint))?.id,
    ).toBe(tailscaleEndpoint.id);
  });

  it("assigns distinct preference keys to distinct manual relay endpoints", () => {
    const secondManual: AdvertisedEndpoint = {
      ...manualIpHttpsEndpoint,
      id: "manual:https://t3.example.com",
      httpBaseUrl: "https://t3.example.com/",
      wsBaseUrl: "wss://t3.example.com/",
    };
    expect(endpointDefaultPreferenceKey(manualIpHttpsEndpoint)).not.toBe(
      endpointDefaultPreferenceKey(secondManual),
    );
  });
});
