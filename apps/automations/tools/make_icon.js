// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
/* Writes the entry-point icon: 140x140 RGBA PNG, a white ring with a
 * circular arrow head (an "automation" loop) on transparent ground.
 *   node tools/make_icon.js */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

function crc32(buf) {
    let c, crc = 0xffffffff;
    for (let n = 0; n < buf.length; n++) {
        c = (crc ^ buf[n]) & 0xff;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        crc = (crc >>> 8) ^ c;
    }
    return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
}
function png(w, h, px) {
    const raw = Buffer.alloc((w * 4 + 1) * h);
    for (let y = 0; y < h; y++) {
        raw[y * (w * 4 + 1)] = 0;
        px.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}
const W = 140, C = 70, SS = 4;
const px = Buffer.alloc(W * W * 4);
function inside(x, y) {
    const dx = x - C, dy = y - C, r = Math.sqrt(dx * dx + dy * dy);
    const a = Math.atan2(dy, dx);
    // ring from -150deg round to +120deg, gap at the top left
    const ring = r >= 38 && r <= 50 && !(a < -1.6 && a > -2.7);
    // arrow head at the gap's end (angle -1.6 rad), pointing clockwise
    const ax = C + 44 * Math.cos(-1.6), ay = C + 44 * Math.sin(-1.6);
    const u = x - ax, v = y - ay;
    const head = v >= -18 && v <= 18 && u <= 0 && u >= -22 + Math.abs(v) * 1.2 - 22 && u >= -24 && Math.abs(v) <= 18 + u * 0.8;
    const dot = r <= 12;
    return ring || head || dot;
}
for (let y = 0; y < W; y++) {
    for (let x = 0; x < W; x++) {
        let n = 0;
        for (let i = 0; i < SS; i++) for (let j = 0; j < SS; j++) if (inside(x + (i + 0.5) / SS, y + (j + 0.5) / SS)) n++;
        const o = (y * W + x) * 4;
        px[o] = px[o + 1] = px[o + 2] = 255;
        px[o + 3] = Math.round(255 * n / (SS * SS));
    }
}
fs.writeFileSync(path.join(__dirname, '..', 'package/rhmiData/variantGroups/Common/images/luca_automations_icon.png'), png(W, W, px));
module.exports = { png };
