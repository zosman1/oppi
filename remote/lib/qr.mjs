// A small QR encoder (byte mode, error correction level M, versions 1-20: up to 666 bytes) and a terminal renderer.
const ECC = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26]; // codewords per block
const BLOCKS = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16];
const MASKS = [
	(x, y) => (x + y) % 2,
	(_x, y) => y % 2,
	(x) => x % 3,
	(x, y) => (x + y) % 3,
	(x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2,
	(x, y) => ((x * y) % 2) + ((x * y) % 3),
	(x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2,
	(x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2,
];

function rawBits(version) {
	let bits = (16 * version + 128) * version + 64;
	if (version >= 2) {
		const align = Math.floor(version / 7) + 2;
		bits -= (25 * align - 10) * align - 55;
		if (version >= 7) bits -= 36;
	}
	return bits;
}
const dataCodewords = (version) => (rawBits(version) >> 3) - ECC[version] * BLOCKS[version];

function gfMul(a, b) {
	let z = 0;
	for (let i = 7; i >= 0; i--) z = (z << 1) ^ ((z >>> 7) * 0x11d) ^ (((b >>> i) & 1) * a);
	return z;
}
function rsDivisor(degree) {
	const result = new Uint8Array(degree);
	result[degree - 1] = 1;
	let root = 1;
	for (let i = 0; i < degree; i++) {
		for (let j = 0; j < degree; j++) result[j] = gfMul(result[j], root) ^ (j + 1 < degree ? result[j + 1] : 0);
		root = gfMul(root, 2);
	}
	return result;
}
function rsRemainder(data, divisor) {
	const result = new Uint8Array(divisor.length);
	for (const byte of data) {
		const factor = byte ^ result[0];
		result.copyWithin(0, 1);
		result[result.length - 1] = 0;
		for (let i = 0; i < result.length; i++) result[i] ^= gfMul(divisor[i], factor);
	}
	return result;
}

function codewords(bytes, version) {
	const capacity = dataCodewords(version);
	const bits = [];
	const put = (value, n) => {
		for (let i = n - 1; i >= 0; i--) bits.push((value >>> i) & 1);
	};
	put(4, 4);
	put(bytes.length, version < 10 ? 8 : 16);
	for (const b of bytes) put(b, 8);
	put(0, Math.min(4, capacity * 8 - bits.length));
	put(0, (8 - (bits.length % 8)) % 8);
	for (let pad = 0xec; bits.length < capacity * 8; pad ^= 0xec ^ 0x11) put(pad, 8);
	const data = new Uint8Array(capacity);
	bits.forEach((bit, i) => (data[i >> 3] |= bit << (7 - (i & 7))));

	// Split into blocks (short ones first), add error correction, interleave.
	const count = BLOCKS[version];
	const total = rawBits(version) >> 3;
	const short = count - (total % count);
	const shortData = Math.floor(total / count) - ECC[version];
	const divisor = rsDivisor(ECC[version]);
	const blocks = [];
	for (let i = 0, k = 0; i < count; i++) {
		const chunk = data.subarray(k, (k += shortData + (i < short ? 0 : 1)));
		blocks.push({ chunk, ecc: rsRemainder(chunk, divisor) });
	}
	const out = [];
	for (let i = 0; i <= shortData; i++) for (const b of blocks) if (i < b.chunk.length) out.push(b.chunk[i]);
	for (let i = 0; i < ECC[version]; i++) for (const b of blocks) out.push(b.ecc[i]);
	return out;
}

function penalty(m) {
	const size = m.length;
	let score = 0;
	let dark = 0;
	for (const at of [(a, b) => m[a][b], (a, b) => m[b][a]]) {
		for (let a = 0; a < size; a++) {
			let run = 0;
			let line = "";
			for (let b = 0; b < size; b++) {
				run = b && at(a, b) === at(a, b - 1) ? run + 1 : 1;
				if (run === 5) score += 3;
				else if (run > 5) score++;
				line += at(a, b);
			}
			for (let i = 0; i + 11 <= size; i++) {
				const s = line.slice(i, i + 11);
				if (s === "10111010000" || s === "00001011101") score += 40;
			}
		}
	}
	for (let y = 0; y < size; y++) {
		for (let x = 0; x < size; x++) {
			dark += m[y][x];
			if (y && x && m[y][x] === m[y][x - 1] && m[y][x] === m[y - 1][x] && m[y][x] === m[y - 1][x - 1]) score += 3;
		}
	}
	return score + Math.floor(Math.abs((dark * 20) / (size * size) - 10)) * 10;
}

/** Rows of 0/1, dark = 1, without the quiet zone. */
export function qrMatrix(text) {
	const bytes = Buffer.from(text, "utf8");
	let version = 1;
	while (version <= 20 && 4 + (version < 10 ? 8 : 16) + bytes.length * 8 > dataCodewords(version) * 8) version++;
	if (version > 20) throw new Error("text too long for a QR code");
	const size = version * 4 + 17;
	const grid = Array.from({ length: size }, () => new Array(size).fill(0));
	const fixed = Array.from({ length: size }, () => new Array(size).fill(false));
	const set = (m, x, y, dark) => {
		m[y][x] = dark ? 1 : 0;
		fixed[y][x] = true;
	};

	for (let i = 0; i < size; i++) {
		set(grid, 6, i, i % 2 === 0);
		set(grid, i, 6, i % 2 === 0);
	}
	for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
		for (let dy = -4; dy <= 4; dy++) {
			for (let dx = -4; dx <= 4; dx++) {
				const x = cx + dx;
				const y = cy + dy;
				const d = Math.max(Math.abs(dx), Math.abs(dy));
				if (x >= 0 && x < size && y >= 0 && y < size) set(grid, x, y, d !== 2 && d !== 4);
			}
		}
	}
	if (version > 1) {
		const n = Math.floor(version / 7) + 2;
		const step = Math.floor((version * 8 + n * 3 + 5) / (n * 4 - 4)) * 2;
		const at = [6];
		for (let pos = size - 7; at.length < n; pos -= step) at.splice(1, 0, pos);
		at.forEach((cx, i) =>
			at.forEach((cy, j) => {
				if ((i === 0 && j === 0) || (i === 0 && j === n - 1) || (i === n - 1 && j === 0)) return;
				for (let dy = -2; dy <= 2; dy++)
					for (let dx = -2; dx <= 2; dx++) set(grid, cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
			}),
		);
	}
	if (version >= 7) {
		let rem = version;
		for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
		const bits = (version << 12) | rem;
		for (let i = 0; i < 18; i++) {
			const a = size - 11 + (i % 3);
			const b = Math.floor(i / 3);
			set(grid, a, b, (bits >>> i) & 1);
			set(grid, b, a, (bits >>> i) & 1);
		}
	}
	const format = (m, mask) => {
		let rem = mask; // level M is 00
		for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
		const bits = ((mask << 10) | rem) ^ 0x5412;
		const bit = (i) => (bits >>> i) & 1;
		for (let i = 0; i <= 5; i++) set(m, 8, i, bit(i));
		set(m, 8, 7, bit(6));
		set(m, 8, 8, bit(7));
		set(m, 7, 8, bit(8));
		for (let i = 9; i < 15; i++) set(m, 14 - i, 8, bit(i));
		for (let i = 0; i < 8; i++) set(m, size - 1 - i, 8, bit(i));
		for (let i = 8; i < 15; i++) set(m, 8, size - 15 + i, bit(i));
		set(m, 8, size - 8, 1);
	};
	format(grid, 0); // reserves the cells

	const data = codewords(bytes, version);
	let i = 0;
	for (let right = size - 1; right >= 1; right -= 2) {
		if (right === 6) right = 5;
		for (let v = 0; v < size; v++) {
			for (let j = 0; j < 2; j++) {
				const x = right - j;
				const y = ((right + 1) & 2) === 0 ? size - 1 - v : v;
				if (!fixed[y][x] && i < data.length * 8) {
					grid[y][x] = (data[i >> 3] >>> (7 - (i & 7))) & 1;
					i++;
				}
			}
		}
	}

	let best;
	for (let mask = 0; mask < 8; mask++) {
		const m = grid.map((row, y) => row.map((v, x) => (!fixed[y][x] && MASKS[mask](x, y) === 0 ? v ^ 1 : v)));
		format(m, mask);
		const score = penalty(m);
		if (!best || score < best.score) best = { score, m };
	}
	return best.m;
}

/**
 * Terminal lines, two modules per character cell. With color, black on white is set explicitly, so it scans on any
 * theme; without, light modules are drawn as blocks, which suits a dark terminal.
 */
export function qrLines(text, { color = true, quiet = 4 } = {}) {
	const m = qrMatrix(text);
	const size = m.length;
	const dark = (x, y) => m[y]?.[x] === 1;
	const lines = [];
	for (let y = -quiet; y < size + quiet; y += 2) {
		let line = "";
		for (let x = -quiet; x < size + quiet; x++) {
			const top = dark(x, y) === color;
			const bottom = (y + 1 < size + quiet ? dark(x, y + 1) : false) === color;
			line += top ? (bottom ? "█" : "▀") : bottom ? "▄" : " ";
		}
		lines.push(color ? `\x1b[38;5;16;48;5;231m${line}\x1b[0m` : line);
	}
	return lines;
}
