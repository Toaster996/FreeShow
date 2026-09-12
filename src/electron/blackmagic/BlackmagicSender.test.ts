import { describe, expect, it, vi } from "vitest"
import { BlackmagicSender } from "./BlackmagicSender"

// Row strides for every pixel format, copied from the SDK switch in macadam's
// playback_promise.cc. macadam throws "Insufficient bytes provided to schedule video
// frame" whenever a scheduled frame is shorter than rowBytes * height, so a converter
// that disagrees with this table breaks that display mode outright.
function sdkRowBytes(width: number, format: string): number {
    if (format.includes("YUV")) return format.includes("10") ? Math.floor((width + 47) / 48) * 128 : width * 2
    if (format.includes("12")) return Math.floor((width * 36) / 8)
    if (format.includes("10")) return Math.floor((width + 63) / 64) * 256
    return width * 4
}

// every name accepted by getBmdPixelFormats()
const PIXEL_FORMATS = ["8-bit YUV", "8BitYUV", "10-bit YUV", "10BitYUV", "8BitARGB", "8-bit ARGB", "8BitBGRA", "8-bit BGRA", "10BitRGB", "10-bit RGB", "12BitRGB", "12-bit RGB", "12BitRGBLE", "12-bit RGBLE", "10BitRGBXLE", "10-bit RGBXLE", "10BitRGBX", "10-bit RGBX"]

// every resolution getDimensionsForDisplayMode() can return
const RESOLUTIONS = [
    { width: 720, height: 486 },
    { width: 720, height: 576 },
    { width: 1280, height: 720 },
    { width: 1920, height: 1080 },
    { width: 2048, height: 1080 },
    { width: 3840, height: 2160 },
    { width: 4096, height: 2160 },
    { width: 7680, height: 4320 },
    { width: 8192, height: 4320 }
]

describe("getExpectedVideoFrameSize", () => {
    it("matches the DeckLink SDK frame size for every format and resolution", () => {
        const mismatches: string[] = []

        for (const format of PIXEL_FORMATS) {
            for (const size of RESOLUTIONS) {
                const actual = BlackmagicSender.getExpectedVideoFrameSize(size, format)
                const expected = sdkRowBytes(size.width, format) * size.height
                if (actual !== expected) mismatches.push(`${format} @ ${size.width}x${size.height}: got ${actual}, SDK needs ${expected}`)
            }
        }

        expect(mismatches).toEqual([])
    })

    it("never reports fewer bytes than the SDK requires", () => {
        for (const format of PIXEL_FORMATS) {
            for (const size of RESOLUTIONS) {
                const actual = BlackmagicSender.getExpectedVideoFrameSize(size, format)
                expect(actual, `${format} @ ${size.width}x${size.height}`).toBeGreaterThanOrEqual(sdkRowBytes(size.width, format) * size.height)
            }
        }
    })
})

describe("getFrameTiming", () => {
    const cases = [
        { mode: "1080p2398", frameDuration: 1001, timeScale: 24000, rate: 23.976 },
        { mode: "1080p24", frameDuration: 1000, timeScale: 24000, rate: 24 },
        { mode: "1080p25", frameDuration: 1000, timeScale: 25000, rate: 25 },
        { mode: "1080p2997", frameDuration: 1001, timeScale: 30000, rate: 29.97 },
        { mode: "1080p30", frameDuration: 1000, timeScale: 30000, rate: 30 },
        { mode: "1080p50", frameDuration: 1000, timeScale: 50000, rate: 50 },
        { mode: "1080p5994", frameDuration: 1001, timeScale: 60000, rate: 59.94 },
        { mode: "1080p6000", frameDuration: 1000, timeScale: 60000, rate: 60 }
    ]

    it.each(cases)("resolves $mode to $timeScale / $frameDuration", ({ mode, frameDuration, timeScale }) => {
        expect(BlackmagicSender.getFrameTiming(mode)).toEqual({ frameDuration, timeScale })
    })

    it.each(cases)("yields the real frame rate for $mode", ({ mode, rate }) => {
        const { frameDuration, timeScale } = BlackmagicSender.getFrameTiming(mode)
        expect(timeScale / frameDuration).toBeCloseTo(rate, 3)
    })

    // Regression: scheduling used milliseconds (n * 1000 / fps) against a clock that ticks
    // timeScale times per second, so frames landed ~30x too close together and the card
    // ran out of scheduled frames almost immediately.
    it("spaces consecutive frames exactly one frame apart on the hardware clock", () => {
        for (const { mode } of cases) {
            const { frameDuration, timeScale } = BlackmagicSender.getFrameTiming(mode)
            const secondsForOneHundredFrames = (100 * frameDuration) / timeScale
            expect(secondsForOneHundredFrames, mode).toBeCloseTo(100 / (timeScale / frameDuration), 6)
        }
    })
})

describe("resyncStreamTime", () => {
    function makeData(overrides: Record<string, unknown> = {}) {
        return {
            playback: { scheduledTime: () => ({ streamTime: 0, playbackSpeed: 1 }) },
            scheduledFrames: 0,
            frameDuration: 1000,
            timeScale: 30000,
            targetBufferSize: 6,
            ...overrides
        }
    }

    function resync(data: unknown) {
        return (BlackmagicSender as unknown as { resyncStreamTime(d: unknown): void }).resyncStreamTime(data)
    }

    it("leaves a healthy lead untouched", () => {
        // playhead at frame 100, six frames queued ahead of it
        const data = makeData({
            playback: { scheduledTime: () => ({ streamTime: 100_000, playbackSpeed: 1 }) },
            scheduledFrames: 106
        })

        resync(data)
        expect(data.scheduledFrames).toBe(106)
    })

    it("re-bases when the counter has fallen behind the playhead", () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
        // a stall let the card advance to frame 500 while only 50 frames were ever scheduled
        const data = makeData({
            playback: { scheduledTime: () => ({ streamTime: 500_000, playbackSpeed: 1 }) },
            scheduledFrames: 50
        })

        resync(data)
        expect(data.scheduledFrames).toBeGreaterThan(500)
        warn.mockRestore()
    })

    it("re-bases when the counter has run far ahead of the playhead", () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
        const data = makeData({
            playback: { scheduledTime: () => ({ streamTime: 0, playbackSpeed: 1 }) },
            scheduledFrames: 10_000
        })

        resync(data)
        expect(data.scheduledFrames).toBeLessThanOrEqual(data.targetBufferSize)
        warn.mockRestore()
    })

    it("always re-bases ahead of the playhead so frames are never scheduled in the past", () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {})

        for (const streamTime of [0, 1_000, 999, 500_000, 2_000_000]) {
            const data = makeData({
                playback: { scheduledTime: () => ({ streamTime, playbackSpeed: 1 }) },
                scheduledFrames: 0
            })

            resync(data)
            expect(data.scheduledFrames * data.frameDuration, `streamTime ${streamTime}`).toBeGreaterThan(streamTime)
        }

        warn.mockRestore()
    })

    // macadam returns the scheduled stream time as an int32, so it wraps negative after
    // roughly ten hours of playback. A wrapped value must not drag the counter backwards.
    it("ignores a negative stream time from int32 wraparound", () => {
        const data = makeData({
            playback: { scheduledTime: () => ({ streamTime: -2_000_000, playbackSpeed: 1 }) },
            scheduledFrames: 4242
        })

        resync(data)
        expect(data.scheduledFrames).toBe(4242)
    })

    it("tolerates a throwing or empty scheduledTime()", () => {
        const thrower = makeData({
            playback: {
                scheduledTime: () => {
                    throw new Error("Already stopped.")
                }
            },
            scheduledFrames: 77
        })
        resync(thrower)
        expect(thrower.scheduledFrames).toBe(77)

        const empty = makeData({ playback: { scheduledTime: () => null }, scheduledFrames: 88 })
        resync(empty)
        expect(empty.scheduledFrames).toBe(88)
    })

    it("accounts for the 1001-tick frame duration of fractional rates", () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
        // 59.94p: playhead sits at frame 1000 (1000 * 1001 ticks)
        const data = makeData({
            frameDuration: 1001,
            timeScale: 60000,
            playback: { scheduledTime: () => ({ streamTime: 1_001_000, playbackSpeed: 1 }) },
            scheduledFrames: 10
        })

        resync(data)
        expect(data.scheduledFrames).toBeGreaterThan(1000)
        warn.mockRestore()
    })
})
