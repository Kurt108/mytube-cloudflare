import { describe, expect, it } from "vitest";
import {
  bestThumbnail,
  isValidChannelUrl,
  isValidVideoUrl,
  isValidXPostUrl,
  normalizeChannelUrl,
  normalizeXPostUrl,
  parseDuration,
  toUnixTimestamp,
} from "../src/validators";

describe("normalizeChannelUrl", () => {
  it("adds /videos to @handle, channel/<id>, c/<name>, user/<name> forms", () => {
    expect(normalizeChannelUrl("https://www.youtube.com/@name")).toBe("https://www.youtube.com/@name/videos");
    expect(normalizeChannelUrl("https://www.youtube.com/channel/UC123")).toBe(
      "https://www.youtube.com/channel/UC123/videos",
    );
    expect(normalizeChannelUrl("https://www.youtube.com/c/somename")).toBe(
      "https://www.youtube.com/c/somename/videos",
    );
    expect(normalizeChannelUrl("https://www.youtube.com/user/somename")).toBe(
      "https://www.youtube.com/user/somename/videos",
    );
  });

  it("leaves a URL already ending /videos untouched", () => {
    expect(normalizeChannelUrl("https://www.youtube.com/@name/videos")).toBe(
      "https://www.youtube.com/@name/videos",
    );
  });

  it("strips a trailing slash before checking the form", () => {
    expect(normalizeChannelUrl("https://www.youtube.com/@name/")).toBe("https://www.youtube.com/@name/videos");
  });
});

describe("isValidChannelUrl", () => {
  it("accepts only https://www.youtube.com/<form>/videos", () => {
    expect(isValidChannelUrl("https://www.youtube.com/@name/videos")).toBe(true);
    expect(isValidChannelUrl("https://www.youtube.com/channel/UC123/videos")).toBe(true);
  });

  it("rejects http://, other hosts, and missing /videos", () => {
    expect(isValidChannelUrl("http://www.youtube.com/@name/videos")).toBe(false);
    expect(isValidChannelUrl("https://youtube.com/@name/videos")).toBe(false);
    expect(isValidChannelUrl("https://www.youtube.com/@name")).toBe(false);
  });
});

describe("isValidVideoUrl", () => {
  it("accepts youtu.be/<id> and youtube.com/watch?v=<id>", () => {
    expect(isValidVideoUrl("https://youtu.be/dQw4w9WgXcQ")).toBe(true);
    expect(isValidVideoUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ")).toBe(true);
  });

  it("rejects youtube.com/shorts/... (no shorts allowlist entry today)", () => {
    expect(isValidVideoUrl("https://www.youtube.com/shorts/dQw4w9WgXcQ")).toBe(false);
  });
});

describe("normalizeXPostUrl", () => {
  it("canonicalizes public X status URLs and strips tracking parameters", () => {
    expect(normalizeXPostUrl(
      "https://x.com/mom_agency_/status/2130670375285477579?ref_src=twsrc%5Etfw",
    )).toBe("https://x.com/mom_agency_/status/2130670375285477579");
    expect(normalizeXPostUrl("https://twitter.com/name/status/123/")).toBe("https://x.com/name/status/123");
    expect(isValidXPostUrl("https://x.com/name/status/123")).toBe(true);
  });

  it("rejects non-status paths and non-X hosts", () => {
    expect(normalizeXPostUrl("https://x.com/name")).toBeNull();
    expect(normalizeXPostUrl("https://example.com/name/status/123")).toBeNull();
    expect(normalizeXPostUrl("http://x.com/name/status/123")).toBeNull();
  });
});

describe("parseDuration", () => {
  it("parses hours, minutes, seconds", () => {
    expect(parseDuration("PT1H2M3S")).toBe(3723);
    expect(parseDuration("PT5M")).toBe(300);
  });

  it("returns 0 for a non-matching string", () => {
    expect(parseDuration("P0D")).toBe(0);
  });

  it("does not partial-match a string with extra characters around PT...", () => {
    expect(parseDuration("xPT5Mx")).toBe(0);
  });
});

describe("toUnixTimestamp", () => {
  it("converts a known ISO string to known epoch seconds, floored", () => {
    expect(toUnixTimestamp("2026-01-01T00:00:00.500Z")).toBe(1767225600);
  });
});

describe("bestThumbnail", () => {
  it("prefers maxres over standard over high over medium over default", () => {
    expect(
      bestThumbnail({
        default: { url: "default" },
        medium: { url: "medium" },
        high: { url: "high" },
        standard: { url: "standard" },
        maxres: { url: "maxres" },
      }),
    ).toBe("maxres");
    expect(bestThumbnail({ default: { url: "default" }, medium: { url: "medium" } })).toBe("medium");
  });

  it("returns an empty string if none present", () => {
    expect(bestThumbnail({})).toBe("");
  });
});
