/**
 * 產生擴充功能圖示（icons/icon{16,32,48,128}.png）
 *
 *   node scripts/make-icons.mjs
 *
 * 圖案為自行設計的簡單標誌：圓角方塊中三條上升的長條，代表把多個資料來源整合在一起。
 * 不使用富果的標誌。只在修改圖案時需要執行，產生的 PNG 需一併提交。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";

const outdir = join(dirname(fileURLToPath(import.meta.url)), "..", "icons");
const BACKGROUND = [79, 70, 229];
/** 以 16×16 為基準的座標，在 16 / 32 / 48 / 128 都能對齊像素：[x, y, 寬, 高, 圓角, 顏色] */
const SHAPES = [
    [0, 0, 16, 16, 3.5, BACKGROUND],
    [3, 9, 2, 4, 0.5, [199, 210, 254]],
    [7, 6, 2, 7, 0.5, [224, 231, 255]],
    [11, 3, 2, 10, 0.5, [255, 255, 255]],
];
/** 每個像素每邊的取樣數（反鋸齒） */
const SAMPLES = 8;

function inside([x, y, w, h, r], px, py) {
    if (px < x || px > x + w || py < y || py > y + h) return false;
    const dx = Math.max(x + r - px, px - (x + w - r), 0);
    const dy = Math.max(y + r - py, py - (y + h - r), 0);
    return dx * dx + dy * dy <= r * r;
}

function render(size) {
    const rows = Buffer.alloc(size * (size * 4 + 1)); // 每列開頭 1 byte 為濾波方式（0 = 無）
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            const sum = [0, 0, 0];
            let covered = 0;
            for (let i = 0; i < SAMPLES * SAMPLES; i++) {
                const px = ((x + ((i % SAMPLES) + 0.5) / SAMPLES) * 16) / size;
                const py = ((y + (Math.floor(i / SAMPLES) + 0.5) / SAMPLES) * 16) / size;
                const color = SHAPES.findLast((shape) => inside(shape, px, py))?.[5];
                if (!color) continue;
                covered++;
                color.forEach((c, k) => (sum[k] += c));
            }
            const at = y * (size * 4 + 1) + 1 + x * 4;
            if (covered > 0) sum.forEach((c, k) => (rows[at + k] = Math.round(c / covered)));
            rows[at + 3] = Math.round((covered / (SAMPLES * SAMPLES)) * 255);
        }
    }
    return rows;
}

function chunk(type, data) {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
}

function png(size) {
    const header = Buffer.alloc(13);
    header.writeUInt32BE(size, 0);
    header.writeUInt32BE(size, 4);
    header.set([8, 6, 0, 0, 0], 8); // 8 位元 RGBA
    return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), chunk("IDAT", deflateSync(render(size), { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

mkdirSync(outdir, { recursive: true });
for (const size of [16, 32, 48, 128]) {
    const data = png(size);
    writeFileSync(join(outdir, `icon${size}.png`), data);
    console.log(`icons/icon${size}.png  ${data.length} bytes`);
}
