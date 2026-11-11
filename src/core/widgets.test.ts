import * as zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  WIDGET_DEMO_MARKER,
  WIDGET_STATE_MAX_BYTES,
  bumpWidgetDemoState,
  buildWidgetDemoHtml,
  initialWidgetDemoState,
  parseWidgetDemoState,
  widgetHtmlWithinCaps,
  widgetRequestOk,
} from "./widgets.js";

describe("widgets (Bot API 10.4 demo card)", () => {
  it("demo HTML fits both spec caps: raw ≤32 KiB and zlib-9 ≤4 KiB", () => {
    const html = buildWidgetDemoHtml();
    expect(Buffer.byteLength(html, "utf8")).toBeLessThanOrEqual(32_768);
    expect(zlib.deflateSync(Buffer.from(html, "utf8"), { level: 9 }).length).toBeLessThanOrEqual(4_096);
    expect(widgetHtmlWithinCaps(html)).toBe(true);
  });

  it("state: initial round-trips, bump increments, foreign chat_data is refused", () => {
    const init = initialWidgetDemoState();
    const s = parseWidgetDemoState(init);
    expect(s).toEqual({ demo: WIDGET_DEMO_MARKER, n: 0, at: "" });

    const { state, next } = bumpWidgetDemoState(init, "2026-11-11T23:00:00.000Z");
    expect(state?.n).toBe(0);
    const parsed = parseWidgetDemoState(next!);
    expect(parsed?.n).toBe(1);
    expect(parsed?.at).toBe("2026-11-11T23:00:00.000Z");
    expect(Buffer.byteLength(next!, "utf8")).toBeLessThanOrEqual(WIDGET_STATE_MAX_BYTES);

    for (const foreign of [undefined, "", "{}", "not json", JSON.stringify({ demo: "someone-elses", n: 1 }), JSON.stringify({ demo: WIDGET_DEMO_MARKER, n: -3 }), JSON.stringify({ demo: WIDGET_DEMO_MARKER, n: 1.5 }), JSON.stringify({ demo: WIDGET_DEMO_MARKER, n: 1, at: 17 })]) {
      expect(parseWidgetDemoState(foreign as string)).toBeUndefined();
      expect(bumpWidgetDemoState(foreign as string, "x").next).toBeUndefined();
    }
  });

  it("requests: byte-legal only", () => {
    expect(widgetRequestOk("ping")).toBe(true);
    expect(widgetRequestOk("x".repeat(64))).toBe(true);
    expect(widgetRequestOk("x".repeat(65))).toBe(false);
    expect(widgetRequestOk("")).toBe(false);
    // 65 multi-byte chars are >64 bytes
    expect(widgetRequestOk("ж".repeat(65))).toBe(false);
    expect(widgetRequestOk("ж".repeat(20))).toBe(true);
  });
});
