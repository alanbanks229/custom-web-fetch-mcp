// Practice settings for the merge-conflict sandbox.
// feature-a (dark mode) and feature-b (notifications) both edit this file.

export const settings = {
  appName: "web-fetch practice",
  theme: "system",
  accent: "blue",
  fontFamily: "Inter",
  fontSize: 14,
  lineHeight: 1.4,

  notifications: true,
  sound: "none",
  badgeCount: true,
  digest: "daily",

  // Scheduling
  timezone: "UTC",
  weekStartsOn: "monday",
  workdayStart: "09:00",
  workdayEnd: "17:00",
  quietHours: "22:00-07:00",

  // Privacy
  telemetry: false,
  crashReports: true,

  // Network
  maxRetries: 2,
  timeoutMs: 5000,
  cacheTtlSeconds: 300,
  userAgent: "web-fetch-practice/1.0",
  logLevel: "info",
};

export function describe(): string {
  return `${settings.appName} (${settings.theme}, notifications on)`;
}
