import { describe, expect, it } from "vitest";
import { detectVideoMime } from "../../src/utils/media-mime.js";

const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom", "latin1"), Buffer.alloc(8)]);
const QUICKTIME = Buffer.concat([Buffer.from([0, 0, 0, 0x14]), Buffer.from("ftypqt  ", "latin1"), Buffer.alloc(8)]);
const WEBM = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x00, 0x00, 0x00]);

describe("detectVideoMime", () => {
  it("sniffs ftyp brands and the EBML header", () => {
    expect(detectVideoMime(MP4)).toBe("video/mp4");
    expect(detectVideoMime(QUICKTIME)).toBe("video/quicktime");
    expect(detectVideoMime(WEBM)).toBe("video/webm");
  });

  it("trusts a declared video MIME unless the body is plainly text", () => {
    const opaque = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(detectVideoMime(opaque, { declared: "video/mp4" })).toBe("video/mp4");
    expect(detectVideoMime(Buffer.from("<!doctype html><html>oops</html>"), { declared: "video/mp4" })).toBeNull();
  });

  it("falls back to the URL extension but rejects text and unknown payloads", () => {
    const opaque = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(detectVideoMime(opaque, { declared: "application/octet-stream", url: "https://cdn.example/v.mp4?sig=1" }))
      .toBe("video/mp4");
    expect(detectVideoMime(opaque, { url: "https://cdn.example/v.webm" })).toBe("video/webm");
    expect(detectVideoMime(Buffer.from("{\"error\":\"nope\"}"), { url: "https://cdn.example/v.mp4" })).toBeNull();
    expect(detectVideoMime(opaque)).toBeNull();
  });
});
