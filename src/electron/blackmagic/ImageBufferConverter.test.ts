import { describe, expect, it } from "vitest"
import { ImageBufferConverter10Bit, ImageBufferConverter10BitRGB, r210PaddedWidth, r210RowBytes, v210PaddedWidth, v210RowBytes } from "./ImageBufferConverter"

// The DeckLink SDK stride for bmdFormat10BitYUV, copied from macadam's
// playback_promise.cc. macadam throws "Insufficient bytes provided to schedule
// video frame" when a frame is shorter than rowBytes * height.
function sdkV210RowBytes(width: number): number {
    return Math.floor((width + 47) / 48) * 128
}

// the same table's stride for bmdFormat10BitRGB / RGBX / RGBXLE
function sdkR210RowBytes(width: number): number {
    return Math.floor((width + 63) / 64) * 256
}

// widths reachable through BlackmagicSender.getDimensionsForDisplayMode
const SUPPORTED_WIDTHS = [720, 1280, 1920, 2048, 3840, 4096, 7680, 8192]

const REC709 = { r: 218, g: 732, b: 74, u: 552, v: 650 }

function expectedLuma({ r, g, b }: { r: number; g: number; b: number }): number {
    return (REC709.r * r + REC709.g * g + REC709.b * b) >> 8
}

function bgraImage(width: number, height: number, colorAt: (x: number, y: number) => { r: number; g: number; b: number }): Buffer {
    const buf = Buffer.alloc(width * height * 4)
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const { r, g, b } = colorAt(x, y)
            const i = (y * width + x) * 4
            buf[i] = b
            buf[i + 1] = g
            buf[i + 2] = r
            buf[i + 3] = 255
        }
    }
    return buf
}

function argbImage(width: number, height: number, colorAt: (x: number, y: number) => { r: number; g: number; b: number }): Buffer {
    const buf = Buffer.alloc(width * height * 4)
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const { r, g, b } = colorAt(x, y)
            const i = (y * width + x) * 4
            buf[i] = 255
            buf[i + 1] = r
            buf[i + 2] = g
            buf[i + 3] = b
        }
    }
    return buf
}

/** Unpack one v210 row back into per-pixel Y and (chroma-doubled) U/V. */
function decodeV210Row(buf: Buffer, rowStart: number, pixelCount: number) {
    const ys: number[] = []
    const us: number[] = []
    const vs: number[] = []
    let off = rowStart

    while (ys.length < pixelCount) {
        const w0 = buf.readUInt32LE(off)
        const w1 = buf.readUInt32LE(off + 4)
        const w2 = buf.readUInt32LE(off + 8)
        const w3 = buf.readUInt32LE(off + 12)

        const u0 = w0 & 0x3ff
        const y0 = (w0 >>> 10) & 0x3ff
        const v0 = (w0 >>> 20) & 0x3ff
        const y1 = w1 & 0x3ff
        const u2 = (w1 >>> 10) & 0x3ff
        const y2 = (w1 >>> 20) & 0x3ff
        const v2 = w2 & 0x3ff
        const y3 = (w2 >>> 10) & 0x3ff
        const u4 = (w2 >>> 20) & 0x3ff
        const y4 = w3 & 0x3ff
        const v4 = (w3 >>> 10) & 0x3ff
        const y5 = (w3 >>> 20) & 0x3ff

        ys.push(y0, y1, y2, y3, y4, y5)
        us.push(u0, u0, u2, u2, u4, u4)
        vs.push(v0, v0, v2, v2, v4, v4)
        off += 16
    }

    return { ys: ys.slice(0, pixelCount), us: us.slice(0, pixelCount), vs: vs.slice(0, pixelCount) }
}

describe("v210 stride", () => {
    it("matches the DeckLink SDK row stride for every supported width", () => {
        for (const width of SUPPORTED_WIDTHS) {
            expect(v210RowBytes(width), `width ${width}`).toBe(sdkV210RowBytes(width))
        }
    })

    it("pads the width to a whole number of 48-pixel blocks", () => {
        for (const width of SUPPORTED_WIDTHS) {
            const padded = v210PaddedWidth(width)
            expect(padded % 48, `width ${width}`).toBe(0)
            expect(padded).toBeGreaterThanOrEqual(width)
            expect(padded - width).toBeLessThan(48)
        }
    })

    it("writes exactly one stride worth of bytes per row", () => {
        for (const width of SUPPORTED_WIDTHS) {
            // 6 pixels are packed into each 16-byte group
            expect((v210PaddedWidth(width) / 6) * 16, `width ${width}`).toBe(v210RowBytes(width))
        }
    })
})

describe("ImageBufferConverter10Bit.BGRAtoYUV", () => {
    it.each(SUPPORTED_WIDTHS)("produces a rowBytes * height buffer at width %i", (width) => {
        const height = 4
        const out = ImageBufferConverter10Bit.BGRAtoYUV(
            bgraImage(width, height, () => ({ r: 0, g: 0, b: 0 })),
            { width, height }
        )
        expect(out.length).toBe(sdkV210RowBytes(width) * height)
    })

    // Regression: rows used to be packed at ceil(width / 6) * 16, which is short of the
    // SDK stride whenever the width is not a multiple of 48 (720, 1280, 2048, 4096, 8192).
    // Every row after the first then started at the wrong offset and the picture sheared.
    it("starts each row on the SDK stride boundary", () => {
        const width = 1280
        const height = 3
        const rows = [
            { r: 255, g: 255, b: 255 },
            { r: 0, g: 0, b: 0 },
            { r: 255, g: 0, b: 0 }
        ]

        const out = ImageBufferConverter10Bit.BGRAtoYUV(
            bgraImage(width, height, (_x, y) => rows[y]),
            { width, height }
        )
        const rowBytes = sdkV210RowBytes(width)

        for (let y = 0; y < height; y++) {
            const { ys } = decodeV210Row(out, y * rowBytes, width)
            const expected = expectedLuma(rows[y])
            expect(ys[0], `row ${y} first pixel`).toBe(expected)
            expect(ys[width - 1], `row ${y} last pixel`).toBe(expected)
        }
    })

    it("round-trips luma and chroma for a known colour", () => {
        const width = 48
        const height = 1
        const color = { r: 200, g: 120, b: 40 }

        const out = ImageBufferConverter10Bit.BGRAtoYUV(
            bgraImage(width, height, () => color),
            { width, height }
        )
        const { ys, us, vs } = decodeV210Row(out, 0, width)

        const luma8 = (REC709.r * color.r + REC709.g * color.g + REC709.b * color.b) >> 10
        const expectedU = (((color.b - luma8) * REC709.u) >> 8) + 512
        const expectedV = (((color.r - luma8) * REC709.v) >> 8) + 512

        for (let x = 0; x < width; x++) {
            expect(ys[x]).toBe(expectedLuma(color))
            expect(us[x]).toBe(expectedU)
            expect(vs[x]).toBe(expectedV)
        }
    })

    it("keeps every 10-bit component within range", () => {
        const width = 96
        const height = 2
        // extremes, which is where clamping bugs show up
        const image = bgraImage(width, height, (x) => (x % 2 === 0 ? { r: 255, g: 255, b: 255 } : { r: 0, g: 0, b: 0 }))

        const out = ImageBufferConverter10Bit.BGRAtoYUV(image, { width, height })
        const { ys, us, vs } = decodeV210Row(out, 0, width)

        for (const component of [...ys, ...us, ...vs]) {
            expect(component).toBeGreaterThanOrEqual(0)
            expect(component).toBeLessThanOrEqual(1023)
        }
    })

    // The conversion buffers are pooled and allocated with allocUnsafe, so the padding
    // columns must be written rather than left holding a previous frame's pixels.
    it("fills the padding columns instead of leaking pool contents", () => {
        const width = 1280
        const height = 1
        const paddedWidth = v210PaddedWidth(width)
        expect(paddedWidth).toBeGreaterThan(width)

        const dirty = Buffer.alloc(v210RowBytes(width) * height, 0xff)
        const out = ImageBufferConverter10Bit.BGRAtoYUV(
            bgraImage(width, height, () => ({ r: 255, g: 255, b: 255 })),
            { width, height },
            dirty
        )
        const { ys, us, vs } = decodeV210Row(out, 0, paddedWidth)

        for (let x = width; x < paddedWidth; x++) {
            expect(ys[x], `padding pixel ${x}`).toBe(64)
            expect(us[x], `padding pixel ${x}`).toBe(512)
            expect(vs[x], `padding pixel ${x}`).toBe(512)
        }
    })

    it("reuses a supplied output buffer", () => {
        const width = 96
        const height = 2
        const reusable = Buffer.allocUnsafe(v210RowBytes(width) * height)

        const out = ImageBufferConverter10Bit.BGRAtoYUV(
            bgraImage(width, height, () => ({ r: 10, g: 20, b: 30 })),
            { width, height },
            reusable
        )
        expect(out).toBe(reusable)
    })

    it("allocates when the supplied buffer is too small", () => {
        const width = 96
        const height = 2
        const tooSmall = Buffer.allocUnsafe(16)

        const out = ImageBufferConverter10Bit.BGRAtoYUV(
            bgraImage(width, height, () => ({ r: 10, g: 20, b: 30 })),
            { width, height },
            tooSmall
        )
        expect(out).not.toBe(tooSmall)
        expect(out.length).toBe(v210RowBytes(width) * height)
    })
})

describe("ImageBufferConverter10Bit.ARGBtoYUV", () => {
    it.each(SUPPORTED_WIDTHS)("produces a rowBytes * height buffer at width %i", (width) => {
        const height = 4
        const out = ImageBufferConverter10Bit.ARGBtoYUV(
            argbImage(width, height, () => ({ r: 0, g: 0, b: 0 })),
            { width, height }
        )
        expect(out.length).toBe(sdkV210RowBytes(width) * height)
    })

    it("matches the BGRA converter for the same pixels", () => {
        const width = 1280
        const height = 3
        const colorAt = (x: number, y: number) => ({ r: (x * 7 + y) % 256, g: (x * 13 + y * 3) % 256, b: (x * 29 + y * 5) % 256 })

        const fromBgra = ImageBufferConverter10Bit.BGRAtoYUV(bgraImage(width, height, colorAt), { width, height })
        const fromArgb = ImageBufferConverter10Bit.ARGBtoYUV(argbImage(width, height, colorAt), { width, height })

        expect(fromArgb.equals(fromBgra)).toBe(true)
    })
})

describe("r210 stride", () => {
    it("matches the DeckLink SDK row stride for every supported width", () => {
        for (const width of SUPPORTED_WIDTHS) {
            expect(r210RowBytes(width), `width ${width}`).toBe(sdkR210RowBytes(width))
        }
    })

    it("pads the width to a whole number of 64-pixel blocks", () => {
        for (const width of SUPPORTED_WIDTHS) {
            const padded = r210PaddedWidth(width)
            expect(padded % 64, `width ${width}`).toBe(0)
            expect(padded).toBeGreaterThanOrEqual(width)
            expect(padded * 4, `width ${width}`).toBe(r210RowBytes(width))
        }
    })
})

describe("ImageBufferConverter10BitRGB", () => {
    const unpackBE = (buf: Buffer, i: number) => buf.readUInt32BE(i)
    const unpackLE = (buf: Buffer, i: number) => buf.readUInt32LE(i)
    const channels = (packed: number) => ({ b: packed & 0x3ff, g: (packed >>> 10) & 0x3ff, r: (packed >>> 20) & 0x3ff })
    const to10Bit = (v8: number) => (v8 << 2) & 0x3ff

    it.each(SUPPORTED_WIDTHS)("produces a rowBytes * height buffer at width %i", (width) => {
        const height = 4
        const out = ImageBufferConverter10BitRGB.BGRAtoRGB(
            bgraImage(width, height, () => ({ r: 0, g: 0, b: 0 })),
            { width, height }
        )
        expect(out.length).toBe(sdkR210RowBytes(width) * height)
    })

    // Regression: rows were packed at width * 4, which is short of the SDK stride
    // whenever the width is not a multiple of 64 — i.e. the 720-wide SD modes.
    it("starts each row on the SDK stride boundary", () => {
        const width = 720
        const height = 3
        const rows = [
            { r: 252, g: 0, b: 0 },
            { r: 0, g: 252, b: 0 },
            { r: 0, g: 0, b: 252 }
        ]

        const out = ImageBufferConverter10BitRGB.BGRAtoRGB(
            bgraImage(width, height, (_x, y) => rows[y]),
            { width, height }
        )
        const rowBytes = sdkR210RowBytes(width)

        for (let y = 0; y < height; y++) {
            for (const x of [0, width - 1]) {
                const { r, g, b } = channels(unpackBE(out, y * rowBytes + x * 4))
                expect({ r, g, b }, `row ${y} pixel ${x}`).toEqual({ r: to10Bit(rows[y].r), g: to10Bit(rows[y].g), b: to10Bit(rows[y].b) })
            }
        }
    })

    it("fills the padding columns instead of leaking pool contents", () => {
        const width = 720
        const height = 1
        const paddedWidth = r210PaddedWidth(width)
        expect(paddedWidth).toBeGreaterThan(width)

        const dirty = Buffer.alloc(r210RowBytes(width) * height, 0xff)
        const out = ImageBufferConverter10BitRGB.BGRAtoRGB(
            bgraImage(width, height, () => ({ r: 255, g: 255, b: 255 })),
            { width, height },
            dirty
        )

        for (let x = width; x < paddedWidth; x++) {
            expect(channels(unpackBE(out, x * 4)), `padding pixel ${x}`).toEqual({ r: 0, g: 0, b: 0 })
        }
    })

    it("packs ARGB and BGRA sources identically", () => {
        const width = 720
        const height = 2
        const colorAt = (x: number, y: number) => ({ r: (x * 7 + y) % 256, g: (x * 13 + y * 3) % 256, b: (x * 29 + y * 5) % 256 })

        const fromBgra = ImageBufferConverter10BitRGB.BGRAtoRGB(bgraImage(width, height, colorAt), { width, height })
        const fromArgb = ImageBufferConverter10BitRGB.ARGBtoRGB(argbImage(width, height, colorAt), { width, height })

        expect(fromArgb.equals(fromBgra)).toBe(true)
    })

    it("writes the little-endian variant as the byte-swapped big-endian one", () => {
        const width = 128
        const height = 2
        const colorAt = (x: number, y: number) => ({ r: (x * 3 + y) % 256, g: (x * 5 + y) % 256, b: (x * 11 + y) % 256 })

        const be = ImageBufferConverter10BitRGB.BGRAtoRGB(bgraImage(width, height, colorAt), { width, height })
        const le = ImageBufferConverter10BitRGB.BGRAtoRGBXLE(bgraImage(width, height, colorAt), { width, height })

        expect(le.length).toBe(be.length)
        for (let i = 0; i < be.length; i += 4) {
            expect(unpackLE(le, i), `word at ${i}`).toBe(unpackBE(be, i))
        }
    })

    it("keeps RGBX identical to RGB", () => {
        const width = 128
        const height = 2
        const colorAt = (x: number, y: number) => ({ r: (x + y) % 256, g: (x * 2 + y) % 256, b: (x * 3 + y) % 256 })

        const rgb = ImageBufferConverter10BitRGB.BGRAtoRGB(bgraImage(width, height, colorAt), { width, height })
        const rgbx = ImageBufferConverter10BitRGB.BGRAtoRGBX(bgraImage(width, height, colorAt), { width, height })

        expect(rgbx.equals(rgb)).toBe(true)
    })

    it("keeps every 10-bit component within range", () => {
        const width = 128
        const height = 2
        const out = ImageBufferConverter10BitRGB.BGRAtoRGB(
            bgraImage(width, height, (x) => (x % 2 === 0 ? { r: 255, g: 255, b: 255 } : { r: 0, g: 0, b: 0 })),
            { width, height }
        )

        for (let i = 0; i < out.length; i += 4) {
            const { r, g, b } = channels(unpackBE(out, i))
            for (const component of [r, g, b]) {
                expect(component).toBeGreaterThanOrEqual(0)
                expect(component).toBeLessThanOrEqual(1023)
            }
        }
    })
})
