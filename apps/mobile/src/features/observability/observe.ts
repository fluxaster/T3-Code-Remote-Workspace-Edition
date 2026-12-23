// Mobile crash report uploads are disabled in T3 Code Remote Workspace Edition.
export const crashReportingAvailable = false;

export async function setCrashReportsEnabled(_enabled: boolean) {
  // No-op: outbound crash reporting is permanently disabled.
}
