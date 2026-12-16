//#region src/compiler-output/profile.ts
function freeze(value) {
	if (value && typeof value === "object") {
		for (const child of Object.values(value)) freeze(child);
		Object.freeze(value);
	}
	return value;
}
/**
* GCC 14.2's x86-64 output under the flag groups below (`docs/design/x86-compiler-assembly-
* translation-plan.md`, "Input profile"). The optimization levels are the ones the corpus
* (`tests/fixtures/gcc-intel-v1`) passes at.
*/
const GCC_INTEL_V1 = freeze({
	id: "gcc-intel-v1",
	compiler: {
		name: "GCC",
		version: "14.2",
		target: "x86-64"
	},
	flags: {
		translation: [
			"-masm=intel",
			"-fno-pie",
			"-fno-stack-protector",
			"-fcf-protection=none",
			"-fno-verbose-asm"
		],
		locations: ["-g1"],
		target: ["-march=x86-64", "-mtune=generic"],
		language: {
			c: ["-std=c17"],
			cpp: [
				"-std=c++17",
				"-fno-exceptions",
				"-fno-rtti"
			]
		}
	},
	optimizations: [
		"0",
		"1",
		"2",
		"3",
		"s"
	]
});
const PROFILES = freeze({ "gcc-intel-v1": {
	profile: GCC_INTEL_V1,
	rules: { gnuUniqueObject: "weak-object" }
} });
/** The profile and its rules for an id; throws for an id this package does not know. */
function resolveProfile(id) {
	if (typeof id !== "string" || !Object.hasOwn(PROFILES, id)) throw new Error(`Unknown compiler-output translation profile ${JSON.stringify(id)}; known profiles: ${Object.keys(PROFILES).join(", ")}`);
	return PROFILES[id];
}
//#endregion
//#region src/compiler-output/lexer.ts
/** GNU as symbol names; quoted names and names with other characters are not read. */
const GAS_SYMBOL = /^[A-Za-z_.$][A-Za-z0-9_.$]*$/;
/**
* Control characters other than a tab (C0, DEL and C1) and the Unicode line and paragraph
* separators. GCC writes none of them inside a line, and the separators and a carriage return end a
* line for `.` in a regular expression, so the statement patterns cannot read past them.
*/
const UNREADABLE_CHARACTER = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u2028\u2029]/;
/**
* The first character of a line that the lexer does not read, with its one-based column, or null.
* A carriage return at the very end is part of a CRLF line ending, which {@link lexLine} drops.
*/
function unreadableCharacter(raw) {
	const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
	const found = UNREADABLE_CHARACTER.exec(line);
	return found ? {
		codePoint: found[0].charCodeAt(0),
		column: found.index + 1
	} : null;
}
/**
* Splits a line into statements the way GNU as does for x86: `#` starts a comment and `;` separates
* statements, except inside a string. A line with an {@link unreadableCharacter} is not lexed.
*/
function lexLine(raw) {
	const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
	const first = line.search(/\S/);
	if (first < 0) return { kind: "blank" };
	if (line[first] === "#") return {
		kind: "comment",
		text: {
			text: line.slice(first).trimEnd(),
			column: first + 1
		}
	};
	let inString = false;
	let comment = null;
	const separators = [];
	for (let index = first; index < line.length; index += 1) {
		const character = line[index];
		if (inString) {
			if (character === "\\") index += 1;
			else if (character === "\"") inString = false;
			continue;
		}
		if (character === "\"") inString = true;
		else if (character === "#") {
			comment = index;
			break;
		} else if (character === ";") separators.push(index);
	}
	const end = comment ?? line.length;
	const statements = [];
	let start = first;
	for (const cut of [...separators, end]) {
		lexStatements(line.slice(start, cut), start + 1, statements);
		start = cut + 1;
	}
	return {
		kind: "code",
		statements,
		trailingComment: comment === null ? null : comment + 1,
		separators: separators.map((index) => index + 1)
	};
}
/** The label forms a statement can start with, in the order they are tried. */
const LABEL_FORMS = [
	{
		kind: "label",
		pattern: /^([A-Za-z_.$][A-Za-z0-9_.$]*):/
	},
	{
		kind: "numeric-label",
		pattern: /^(\d+):/
	},
	{
		kind: "quoted-label",
		pattern: /^("(?:[^"\\]|\\.)*"):/
	}
];
/** The label `text` starts with, and how many characters it and its colon take. */
function leadingLabel(text) {
	for (const { kind, pattern } of LABEL_FORMS) {
		const match = pattern.exec(text);
		if (match) return {
			kind,
			name: match[1],
			length: match[0].length
		};
	}
	return null;
}
/**
* Appends the statements of one `;`-delimited piece to `statements`: normally one, more when labels
* share its line. A loop rather than recursion, so that any number of labels on one line is read in
* time and stack proportional to its length.
*/
function lexStatements(piece, pieceColumn, statements) {
	let rest = piece;
	let restColumn = pieceColumn;
	for (;;) {
		const leading = rest.search(/\S/);
		if (leading < 0) return;
		const text = rest.slice(leading).trimEnd();
		const column = restColumn + leading;
		const label = leadingLabel(text);
		if (label) {
			statements.push({
				kind: label.kind,
				name: {
					text: label.name,
					column
				}
			});
			rest = text.slice(label.length);
			restColumn = column + label.length;
			continue;
		}
		const directive = /^\.[A-Za-z_][A-Za-z0-9_]*(?=\s|$)/.exec(text);
		if (directive) {
			const after = text.slice(directive[0].length);
			const bodyStart = after.search(/\S/);
			statements.push({
				kind: "directive",
				name: {
					text: directive[0],
					column
				},
				body: bodyStart < 0 ? {
					text: "",
					column: column + text.length
				} : {
					text: after.slice(bodyStart),
					column: column + directive[0].length + bodyStart
				}
			});
			return;
		}
		const assignment = /^([A-Za-z_.$][A-Za-z0-9_.$]*)\s*=/.exec(text);
		if (assignment) statements.push({
			kind: "assignment",
			name: {
				text: assignment[1],
				column
			}
		});
		else if (/^[A-Za-z][A-Za-z0-9]*(?=\s|$)/.test(text)) statements.push({
			kind: "instruction",
			body: {
				text,
				column
			}
		});
		else statements.push({
			kind: "unreadable",
			body: {
				text,
				column
			}
		});
		return;
	}
}
/** Splits at commas outside strings, brackets and parentheses, keeping empty pieces. */
function splitCommas(body) {
	if (!body.text.trim()) return [];
	const pieces = [];
	let depth = 0;
	let inString = false;
	let start = 0;
	const push = (end) => {
		const raw = body.text.slice(start, end);
		const leading = raw.search(/\S/);
		pieces.push(leading < 0 ? {
			text: "",
			column: body.column + start
		} : {
			text: raw.slice(leading).trimEnd(),
			column: body.column + start + leading
		});
	};
	for (let index = 0; index < body.text.length; index += 1) {
		const character = body.text[index];
		if (inString) {
			if (character === "\\") index += 1;
			else if (character === "\"") inString = false;
			continue;
		}
		if (character === "\"") inString = true;
		else if (character === "[" || character === "(") depth += 1;
		else if (character === "]" || character === ")") depth -= 1;
		else if (character === "," && depth === 0) {
			push(index);
			start = index + 1;
		}
	}
	push(body.text.length);
	return pieces;
}
/** Splits at whitespace outside strings, which is how `.file` and `.loc` separate their fields. */
function splitWords(body) {
	const words = [];
	let index = 0;
	const text = body.text;
	while (index < text.length) {
		while (index < text.length && /\s/.test(text[index])) index += 1;
		if (index >= text.length) break;
		const start = index;
		let inString = false;
		while (index < text.length && (inString || !/\s/.test(text[index]))) {
			if (inString && text[index] === "\\") index += 1;
			else if (text[index] === "\"") inString = !inString;
			index += 1;
		}
		words.push({
			text: text.slice(start, index),
			column: body.column + start
		});
	}
	return words;
}
/**
* An integer as GNU as reads it where GCC writes one: decimal, or hexadecimal with `0x`. A decimal
* with a leading zero is octal to GNU as and decimal to NASM, so it is not read at all.
*/
function parseInteger(text) {
	if (/^(?:0|[1-9][0-9]*)$/.test(text)) return BigInt(text);
	if (/^0[xX][0-9a-fA-F]+$/.test(text)) return BigInt(text);
	return null;
}
const SIMPLE_ESCAPES = new Map([
	["b", 8],
	["f", 12],
	["n", 10],
	["r", 13],
	["t", 9],
	["\"", 34],
	["\\", 92]
]);
/**
* The bytes of a GNU as string literal, quotes included in `token`. Every escape GNU as gives a
* meaning is read; anything it would only warn about, or read differently from a C compiler, is an
* error rather than a guess.
*/
function decodeGasString(token) {
	const text = token.text;
	if (text.length < 2 || !text.startsWith("\"") || !text.endsWith("\"")) return { error: `expected a string in double quotes, found \`${text}\`` };
	const bytes = [];
	const encoder = new TextEncoder();
	for (let index = 1; index < text.length - 1; index += 1) {
		const character = text[index];
		if (character === "\"") return { error: `unexpected \`"\` inside \`${text}\`` };
		if (character !== "\\") {
			const code = text.codePointAt(index);
			if (code < 128) bytes.push(code);
			else {
				const unit = String.fromCodePoint(code);
				bytes.push(...encoder.encode(unit));
				index += unit.length - 1;
			}
			continue;
		}
		const escape = text[index + 1];
		if (escape === void 0 || index + 1 >= text.length - 1) return { error: `unfinished escape in \`${text}\`` };
		const simple = SIMPLE_ESCAPES.get(escape);
		if (simple !== void 0) {
			bytes.push(simple);
			index += 1;
			continue;
		}
		const octal = /^[0-7]{1,3}/.exec(text.slice(index + 1, text.length - 1));
		if (octal) {
			if (octal[0].length < 3 && /[89]/.test(text[index + 1 + octal[0].length] ?? "")) return { error: `octal escape followed by a digit GNU as would read into it, in \`${text}\`` };
			const value = Number.parseInt(octal[0], 8);
			if (value > 255) return { error: `octal escape \\${octal[0]} is larger than a byte in \`${text}\`` };
			bytes.push(value);
			index += octal[0].length;
			continue;
		}
		if (escape === "x" || escape === "X") {
			const hex = /^[0-9a-fA-F]{1,2}(?![0-9a-fA-F])/.exec(text.slice(index + 2, text.length - 1));
			if (!hex) return { error: `hexadecimal escape GNU as and NASM read differently in \`${text}\`` };
			bytes.push(Number.parseInt(hex[0], 16));
			index += 1 + hex[0].length;
			continue;
		}
		return { error: `escape \\${escape} has no meaning GNU as defines, in \`${text}\`` };
	}
	return { bytes: Uint8Array.from(bytes) };
}
const NASM_SIMPLE_ESCAPES = new Map([
	[8, "\\b"],
	[9, "\\t"],
	[10, "\\n"],
	[12, "\\f"],
	[13, "\\r"],
	[92, "\\\\"],
	[96, "\\`"]
]);
/**
* A NASM backquote string with exactly these bytes. Printable ASCII is written as itself, the C
* escapes GNU as and NASM share are kept, and every other byte is a three-digit octal escape, which
* NASM reads up to three digits of, so a following digit can never join it.
*/
function encodeNasmString(bytes) {
	let text = "`";
	for (const byte of bytes) {
		const simple = NASM_SIMPLE_ESCAPES.get(byte);
		if (simple) text += simple;
		else if (byte >= 32 && byte <= 126) text += String.fromCharCode(byte);
		else text += `\\${byte.toString(8).padStart(3, "0")}`;
	}
	return `${text}\``;
}
//#endregion
//#region src/compiler-output/nasm-instruction-set.ts
/**
* Every mnemonic NASM 3.00 assembles, with the operand forms the compiler-output translator lets
* through and why its other forms are rejected. A form is allowed when its template is neither VEX,
* EVEX nor XOP encoded, needs no extension beyond x87, SSE, SSE2 and SSE3, no processor newer than
* the x86-64 baseline, works in 64-bit mode, and is documented, unprivileged and no system
* instruction; `endbr64` is admitted on top. That is what Blink, as the Core builds it, runs.
*
* Generated by `node scripts/generate-nasm-reserved-names.mjs`; edit that script, never this file.
*
* Sources: NASM 3.00 (`../wasm_nasm/nasm`, downloaded by `compile_wasm_nasm.sh`):
* `x86/insns.xda`, `x86/iflags.ph` and `x86/insns.pl`,
* SPDX-License-Identifier: BSD-2-Clause, Copyright 1996-2025 The NASM Authors.
*/
/** Why forms are rejected, as predicates of the mnemonic (`needs SSSE3`, `is privileged`). */
const NASM_REJECTION_REASONS = [
	"is not available in 64-bit mode",
	"needs RAOINT",
	"needs RAOINT and APX (EVEX-encoded)",
	"needs APX (EVEX-encoded)",
	"needs ADX",
	"needs APX and ADX (EVEX-encoded)",
	"needs AVX-512 DQ (VEX-encoded)",
	"needs AVX-512 BW (VEX-encoded)",
	"needs Westmere, beyond the x86-64 baseline",
	"needs AESKLE",
	"needs AESKLEWIDE_KL",
	"needs AVX-512 F (VEX-encoded)",
	"needs BMI1 (VEX-encoded)",
	"needs BMI1 and APX (EVEX-encoded)",
	"was removed from the architecture",
	"needs TBM (XOP-encoded)",
	"needs SSE4.1",
	"needs MPX",
	"is a system instruction",
	"needs BMI2 (VEX-encoded)",
	"needs SMAP",
	"needs CLDEMOTE",
	"needs CLFLUSHOPT",
	"needs VMX",
	"needs CET",
	"is privileged",
	"needs UINTR",
	"needs CLWB",
	"needs CLZERO",
	"needs CMPCCXADD (VEX-encoded)",
	"needs CMPCCXADD and APX (EVEX-encoded)",
	"is undocumented",
	"needs SSE4.2",
	"needs SSE4.2 and APX (EVEX-encoded)",
	"needs MMX",
	"is a NASM pseudo-instruction, not an instruction",
	"needs SGX",
	"needs ENQCMD",
	"needs ENQCMD and APX (EVEX-encoded)",
	"needs FRED",
	"needs SSE4a",
	"needs 3DNow!",
	"needs GFNI",
	"needs HRESET",
	"needs VMX and APX (EVEX-encoded)",
	"needs INVPCID",
	"needs APX and INVPCID (EVEX-encoded)",
	"needs APX",
	"needs AMXTILE (VEX-encoded)",
	"needs LKGS",
	"needs APX (XOP-encoded)",
	"needs LZCNT",
	"needs APX and LZCNT (EVEX-encoded)",
	"needs MONITOR",
	"needs MONITORX",
	"needs MOVBE",
	"needs APX and MOVBE (EVEX-encoded)",
	"needs MOVDIR64B",
	"needs APX and MOVDIR64B (EVEX-encoded)",
	"needs MOVDIRI",
	"needs APX and MOVDIRI (EVEX-encoded)",
	"needs Ivy Bridge or newer, beyond the x86-64 baseline",
	"needs MMX and SSSE3",
	"needs SSSE3",
	"needs PBNDKB",
	"needs PCONFIG",
	"needs Nehalem, beyond the x86-64 baseline",
	"needs PREFETCHI",
	"needs MOVRS",
	"needs PREFETCHWT1",
	"needs PTWRITE",
	"needs APX and MSR_IMM (VEX-encoded)",
	"needs MSRLIST",
	"needs RDPID",
	"needs PKU",
	"needs RDRAND",
	"needs RDSEED",
	"runs only in system-management mode",
	"needs SERIALIZE",
	"needs SHA",
	"needs APX (VEX-encoded)",
	"needs AMXBF16 (VEX-encoded)",
	"needs AMXINT8 (VEX-encoded)",
	"needs AMXFP16 (VEX-encoded)",
	"needs AMXTILE and APX (VEX-encoded)",
	"needs WAITPKG",
	"needs BMI1",
	"needs AVX-512 4VNNIW (EVEX-encoded)",
	"needs AVX-512 4FMAPS (EVEX-encoded)",
	"needs AVX10_2 (EVEX-encoded)",
	"needs AVX (VEX-encoded)",
	"needs AVX-512 and AVX-512 VL (EVEX-encoded)",
	"needs AVX-512 (EVEX-encoded)",
	"needs AVX-512 VL and AVX-512 FP16 and AVX10_1 (EVEX-encoded)",
	"needs AVX-512 FP16 and AVX10_1 (EVEX-encoded)",
	"needs AVX-512 FP16 (EVEX-encoded)",
	"needs AVX-512 and AVX-512 VL and VAES (EVEX-encoded)",
	"needs VAES (VEX-encoded)",
	"needs AVX-512 and VAES (EVEX-encoded)",
	"needs AVX-512 VL and AVX-512 DQ (EVEX-encoded)",
	"needs AVX-512 DQ (EVEX-encoded)",
	"needs AVXNECONVERT (VEX-encoded)",
	"needs AVX2 (VEX-encoded)",
	"needs AVX-512 VL and AVX-512 FP16 (EVEX-encoded)",
	"needs AVX-512 BF16 (EVEX-encoded)",
	"needs AVX-512 FC16 (VEX-encoded)",
	"needs AVX-512 VL and AVX-512 FC16 (VEX-encoded)",
	"needs AVX-512 VL and AVX-512 BW (EVEX-encoded)",
	"needs AVX-512 BW (EVEX-encoded)",
	"needs AVX-512 ER (EVEX-encoded)",
	"needs AVX-512 F and AVX-512 VL and AVX10_1 (EVEX-encoded)",
	"needs AVX-512 F and AVX10_1 (EVEX-encoded)",
	"needs AVX-512 DQ and AVX10_1 (EVEX-encoded)",
	"needs AVX-512 VL and AVX-512 DQ and AVX10_1 (EVEX-encoded)",
	"needs FMA (VEX-encoded)",
	"needs SSE5 (XOP) (VEX-encoded)",
	"needs SSE5 (XOP) (XOP-encoded)",
	"needs AVX2",
	"needs AVX-512 and AVX-512 VL",
	"needs AVX-512",
	"needs AVX-512 PF",
	"needs AVX and GFNI (VEX-encoded)",
	"needs AVX-512 VL and GFNI (EVEX-encoded)",
	"needs AVX-512 and GFNI (EVEX-encoded)",
	"needs AVX-512 VL and AVX-512 VP2INTERSECT (EVEX-encoded)",
	"needs AVX-512 F and AVX-512 VP2INTERSECT (EVEX-encoded)",
	"needs AVX-512 CD and AVX-512 VL (EVEX-encoded)",
	"needs AVX-512 CD (EVEX-encoded)",
	"needs AVX-512 VL and VPCLMULQDQ (EVEX-encoded)",
	"needs VPCLMULQDQ (VEX-encoded)",
	"needs AVX-512 and VPCLMULQDQ (EVEX-encoded)",
	"needs AVX-512 VL and AVX-512 VBMI2 (EVEX-encoded)",
	"needs AVX-512 VBMI2 (EVEX-encoded)",
	"needs AVXVNNIINT8 (VEX-encoded)",
	"needs AVX10_2 and AVX10_VNNIINT (EVEX-encoded)",
	"needs AVX-512 VL and AVX-512 VNNI (EVEX-encoded)",
	"needs AVX-512 VNNI (EVEX-encoded)",
	"needs AVX-512 VL and AVX-512 VBMI (EVEX-encoded)",
	"needs AVX-512 VBMI (EVEX-encoded)",
	"needs AVXIFMA (VEX-encoded)",
	"needs AVX-512 VL and AVX-512 IFMA (EVEX-encoded)",
	"needs AVX-512 IFMA (EVEX-encoded)",
	"needs AVX-512 VL and AVX-512 BITALG (EVEX-encoded)",
	"needs AVX-512 BITALG (EVEX-encoded)",
	"needs AVX-512 VL and AVX-512 VPOPCNTDQ (EVEX-encoded)",
	"needs AVX-512 VPOPCNTDQ (EVEX-encoded)",
	"needs AVX and SHA512 (VEX-encoded)",
	"needs AVX and HSM3 (VEX-encoded)",
	"needs AVX and HSM4 (VEX-encoded)",
	"needs AVX and HSM4 (EVEX-encoded)",
	"needs WBNOINVD",
	"needs WRMSRNS",
	"needs CET and APX (EVEX-encoded)",
	"needs RTM",
	"needs TSXLDTRK"
];
/**
* Each mnemonic with its [allowed forms, rejected forms]. Forms are `|`-separated operand lists,
* `_` for none; each operand is the kinds it accepts: `g` a general register, `m` memory, `i` an
* immediate or branch target, `x` an `xmm` register, `f` an x87 register, so `gm` is a register
* or memory, and `-` a kind no translated operand is (MMX, AVX, mask and system registers). A
* rejected form is followed by `=` and the `+`-separated indices of its reasons in
* {@link NASM_REJECTION_REASONS}. An empty allowed list means no form at all is allowed, and its
* rejected forms are then the single `*`, standing for every form.
*
* A Map rather than an object, so that no mnemonic in the input reads a property every object has,
* such as `constructor`.
*/
const NASM_INSTRUCTION_SET = new Map([
	["aaa", ["", "*=0"]],
	["aad", ["", "*=0"]],
	["aadd", ["", "*=1+2"]],
	["aam", ["", "*=0"]],
	["aand", ["", "*=1+2"]],
	["aas", ["", "*=0"]],
	["adc", ["g,i|g,gm|gm,g|gm,i", "g,g,gm=3|g,gm,g=3|g,gm,i=3"]],
	["adcx", ["", "*=4+5"]],
	["add", ["g,i|g,gm|gm,g|gm,i", "-,-=6+7|-,-,-=6+7|g,g,gm=3|g,gm,g=3|g,gm,i=3"]],
	["addb", ["", "*=6"]],
	["addd", ["", "*=7"]],
	["addpd", ["x,xm", ""]],
	["addps", ["x,xm", ""]],
	["addq", ["", "*=7"]],
	["addsd", ["x,xm", ""]],
	["addss", ["x,xm", ""]],
	["addsubpd", ["x,xm", ""]],
	["addsubps", ["x,xm", ""]],
	["addw", ["", "*=6"]],
	["adox", ["", "*=4+5"]],
	["aesdec", ["", "*=8"]],
	["aesdec128kl", ["", "*=9"]],
	["aesdec256kl", ["", "*=9"]],
	["aesdeclast", ["", "*=8"]],
	["aesdecwide128kl", ["", "*=10"]],
	["aesdecwide256kl", ["", "*=10"]],
	["aesenc", ["", "*=8"]],
	["aesenc128kl", ["", "*=9"]],
	["aesenc256kl", ["", "*=9"]],
	["aesenclast", ["", "*=8"]],
	["aesencwide128kl", ["", "*=10"]],
	["aesencwide256kl", ["", "*=10"]],
	["aesimc", ["", "*=8"]],
	["aeskeygenassist", ["", "*=8"]],
	["and", ["g,i|g,gm|gm,g|gm,i", "-,-=6+7+11|-,-,-=6+7+11|g,g,gm=3|g,gm,g=3|g,gm,i=3"]],
	["andb", ["", "*=6"]],
	["andd", ["", "*=7"]],
	["andn", ["", "*=6+7+11+12+13"]],
	["andnb", ["", "*=6"]],
	["andnd", ["", "*=7"]],
	["andnpd", ["x,xm", ""]],
	["andnps", ["x,xm", ""]],
	["andnq", ["", "*=7"]],
	["andnw", ["", "*=11"]],
	["andpd", ["x,xm", ""]],
	["andps", ["x,xm", ""]],
	["andq", ["", "*=7"]],
	["andw", ["", "*=11"]],
	["aor", ["", "*=1+2"]],
	["arpl", ["", "*=0"]],
	["axor", ["", "*=1+2"]],
	["bb0_reset", ["", "*=14"]],
	["bb1_reset", ["", "*=14"]],
	["bextr", ["", "*=12+13+15"]],
	["blcfill", ["", "*=15"]],
	["blci", ["", "*=15"]],
	["blcic", ["", "*=15"]],
	["blcmsk", ["", "*=15"]],
	["blcs", ["", "*=15"]],
	["blendpd", ["", "*=16"]],
	["blendps", ["", "*=16"]],
	["blendvpd", ["", "*=16"]],
	["blendvps", ["", "*=16"]],
	["blsfill", ["", "*=15"]],
	["blsi", ["", "*=12+13"]],
	["blsic", ["", "*=15"]],
	["blsmsk", ["", "*=12+13"]],
	["blsr", ["", "*=12+13"]],
	["bndcl", ["", "*=17"]],
	["bndcn", ["", "*=17"]],
	["bndcu", ["", "*=17"]],
	["bndldx", ["", "*=17"]],
	["bndmk", ["", "*=17"]],
	["bndmov", ["", "*=17"]],
	["bndstx", ["", "*=17"]],
	["bound", ["", "*=0"]],
	["brkpt", ["", "*=18"]],
	["bsf", ["g,gm", ""]],
	["bsr", ["g,gm", ""]],
	["bswap", ["g", ""]],
	["bt", ["gm,g|gm,i", ""]],
	["btc", ["gm,g|gm,i", ""]],
	["btr", ["gm,g|gm,i", ""]],
	["bts", ["gm,g|gm,i", ""]],
	["bzhi", ["", "*=13+19"]],
	["call", ["i|m|gm", "-=0"]],
	["cbw", ["_", ""]],
	["ccmp", ["", "*=3"]],
	["ccmpa", ["", "*=3"]],
	["ccmpae", ["", "*=3"]],
	["ccmpb", ["", "*=3"]],
	["ccmpbe", ["", "*=3"]],
	["ccmpc", ["", "*=3"]],
	["ccmpe", ["", "*=3"]],
	["ccmpf", ["", "*=3"]],
	["ccmpg", ["", "*=3"]],
	["ccmpge", ["", "*=3"]],
	["ccmpl", ["", "*=3"]],
	["ccmple", ["", "*=3"]],
	["ccmpna", ["", "*=3"]],
	["ccmpnae", ["", "*=3"]],
	["ccmpnb", ["", "*=3"]],
	["ccmpnbe", ["", "*=3"]],
	["ccmpnc", ["", "*=3"]],
	["ccmpne", ["", "*=3"]],
	["ccmpng", ["", "*=3"]],
	["ccmpnge", ["", "*=3"]],
	["ccmpnl", ["", "*=3"]],
	["ccmpnle", ["", "*=3"]],
	["ccmpno", ["", "*=3"]],
	["ccmpns", ["", "*=3"]],
	["ccmpnz", ["", "*=3"]],
	["ccmpo", ["", "*=3"]],
	["ccmps", ["", "*=3"]],
	["ccmpt", ["", "*=3"]],
	["ccmpz", ["", "*=3"]],
	["cdq", ["_", ""]],
	["cdqe", ["_", ""]],
	["cfcmova", ["", "*=3"]],
	["cfcmovae", ["", "*=3"]],
	["cfcmovb", ["", "*=3"]],
	["cfcmovbe", ["", "*=3"]],
	["cfcmovc", ["", "*=3"]],
	["cfcmove", ["", "*=3"]],
	["cfcmovg", ["", "*=3"]],
	["cfcmovge", ["", "*=3"]],
	["cfcmovl", ["", "*=3"]],
	["cfcmovle", ["", "*=3"]],
	["cfcmovna", ["", "*=3"]],
	["cfcmovnae", ["", "*=3"]],
	["cfcmovnb", ["", "*=3"]],
	["cfcmovnbe", ["", "*=3"]],
	["cfcmovnc", ["", "*=3"]],
	["cfcmovne", ["", "*=3"]],
	["cfcmovng", ["", "*=3"]],
	["cfcmovnge", ["", "*=3"]],
	["cfcmovnl", ["", "*=3"]],
	["cfcmovnle", ["", "*=3"]],
	["cfcmovno", ["", "*=3"]],
	["cfcmovnp", ["", "*=3"]],
	["cfcmovns", ["", "*=3"]],
	["cfcmovnz", ["", "*=3"]],
	["cfcmovo", ["", "*=3"]],
	["cfcmovp", ["", "*=3"]],
	["cfcmovpe", ["", "*=3"]],
	["cfcmovpo", ["", "*=3"]],
	["cfcmovs", ["", "*=3"]],
	["cfcmovz", ["", "*=3"]],
	["clac", ["", "*=20"]],
	["clc", ["_", ""]],
	["cld", ["_", ""]],
	["cldemote", ["", "*=21"]],
	["clflush", ["m", ""]],
	["clflushopt", ["", "*=22"]],
	["clgi", ["", "*=23"]],
	["cli", ["", "*=18"]],
	["clrssbsy", ["", "*=24"]],
	["clts", ["", "*=25"]],
	["clui", ["", "*=26"]],
	["clwb", ["", "*=27"]],
	["clzero", ["", "*=28"]],
	["cmc", ["_", ""]],
	["cmova", ["g,gm", "g,g,gm=3"]],
	["cmovae", ["g,gm", "g,g,gm=3"]],
	["cmovb", ["g,gm", "g,g,gm=3"]],
	["cmovbe", ["g,gm", "g,g,gm=3"]],
	["cmovc", ["g,gm", "g,g,gm=3"]],
	["cmove", ["g,gm", "g,g,gm=3"]],
	["cmovg", ["g,gm", "g,g,gm=3"]],
	["cmovge", ["g,gm", "g,g,gm=3"]],
	["cmovl", ["g,gm", "g,g,gm=3"]],
	["cmovle", ["g,gm", "g,g,gm=3"]],
	["cmovna", ["g,gm", "g,g,gm=3"]],
	["cmovnae", ["g,gm", "g,g,gm=3"]],
	["cmovnb", ["g,gm", "g,g,gm=3"]],
	["cmovnbe", ["g,gm", "g,g,gm=3"]],
	["cmovnc", ["g,gm", "g,g,gm=3"]],
	["cmovne", ["g,gm", "g,g,gm=3"]],
	["cmovng", ["g,gm", "g,g,gm=3"]],
	["cmovnge", ["g,gm", "g,g,gm=3"]],
	["cmovnl", ["g,gm", "g,g,gm=3"]],
	["cmovnle", ["g,gm", "g,g,gm=3"]],
	["cmovno", ["g,gm", "g,g,gm=3"]],
	["cmovnp", ["g,gm", "g,g,gm=3"]],
	["cmovns", ["g,gm", "g,g,gm=3"]],
	["cmovnz", ["g,gm", "g,g,gm=3"]],
	["cmovo", ["g,gm", "g,g,gm=3"]],
	["cmovp", ["g,gm", "g,g,gm=3"]],
	["cmovpe", ["g,gm", "g,g,gm=3"]],
	["cmovpo", ["g,gm", "g,g,gm=3"]],
	["cmovs", ["g,gm", "g,g,gm=3"]],
	["cmovz", ["g,gm", "g,g,gm=3"]],
	["cmp", ["g,i|g,gm|gm,g|gm,i", ""]],
	["cmpaexadd", ["", "*=29+30"]],
	["cmpaxadd", ["", "*=29+30"]],
	["cmpbexadd", ["", "*=29+30"]],
	["cmpbxadd", ["", "*=29+30"]],
	["cmpcxadd", ["", "*=29+30"]],
	["cmpeqpd", ["x,xm", ""]],
	["cmpeqps", ["x,xm", ""]],
	["cmpeqsd", ["x,xm", ""]],
	["cmpeqss", ["x,xm", ""]],
	["cmpexadd", ["", "*=29+30"]],
	["cmpgexadd", ["", "*=29+30"]],
	["cmpgxadd", ["", "*=29+30"]],
	["cmplepd", ["x,xm", ""]],
	["cmpleps", ["x,xm", ""]],
	["cmplesd", ["x,xm", ""]],
	["cmpless", ["x,xm", ""]],
	["cmplexadd", ["", "*=29+30"]],
	["cmpltpd", ["x,xm", ""]],
	["cmpltps", ["x,xm", ""]],
	["cmpltsd", ["x,xm", ""]],
	["cmpltss", ["x,xm", ""]],
	["cmplxadd", ["", "*=29+30"]],
	["cmpnaexadd", ["", "*=29+30"]],
	["cmpnaxadd", ["", "*=29+30"]],
	["cmpnbexadd", ["", "*=29+30"]],
	["cmpnbxadd", ["", "*=29+30"]],
	["cmpncxadd", ["", "*=29+30"]],
	["cmpneqpd", ["x,xm", ""]],
	["cmpneqps", ["x,xm", ""]],
	["cmpneqsd", ["x,xm", ""]],
	["cmpneqss", ["x,xm", ""]],
	["cmpnexadd", ["", "*=29+30"]],
	["cmpngexadd", ["", "*=29+30"]],
	["cmpngxadd", ["", "*=29+30"]],
	["cmpnlepd", ["x,xm", ""]],
	["cmpnleps", ["x,xm", ""]],
	["cmpnlesd", ["x,xm", ""]],
	["cmpnless", ["x,xm", ""]],
	["cmpnlexadd", ["", "*=29+30"]],
	["cmpnltpd", ["x,xm", ""]],
	["cmpnltps", ["x,xm", ""]],
	["cmpnltsd", ["x,xm", ""]],
	["cmpnltss", ["x,xm", ""]],
	["cmpnlxadd", ["", "*=29+30"]],
	["cmpnoxadd", ["", "*=29+30"]],
	["cmpnpxadd", ["", "*=29+30"]],
	["cmpnsxadd", ["", "*=29+30"]],
	["cmpnzxadd", ["", "*=29+30"]],
	["cmpordpd", ["x,xm", ""]],
	["cmpordps", ["x,xm", ""]],
	["cmpordsd", ["x,xm", ""]],
	["cmpordss", ["x,xm", ""]],
	["cmpoxadd", ["", "*=29+30"]],
	["cmppd", ["x,xm,i", ""]],
	["cmppexadd", ["", "*=29+30"]],
	["cmppoxadd", ["", "*=29+30"]],
	["cmpps", ["x,xm,i", ""]],
	["cmppxadd", ["", "*=29+30"]],
	["cmpsb", ["_", ""]],
	["cmpsd", ["_|x,xm,i", ""]],
	["cmpsq", ["_", ""]],
	["cmpss", ["x,xm,i", ""]],
	["cmpsw", ["_", ""]],
	["cmpsxadd", ["", "*=29+30"]],
	["cmpunordpd", ["x,xm", ""]],
	["cmpunordps", ["x,xm", ""]],
	["cmpunordsd", ["x,xm", ""]],
	["cmpunordss", ["x,xm", ""]],
	["cmpxchg", ["gm,g", ""]],
	["cmpxchg16b", ["m", ""]],
	["cmpxchg486", ["", "*=31"]],
	["cmpxchg8b", ["m", ""]],
	["cmpzxadd", ["", "*=29+30"]],
	["comisd", ["x,xm", ""]],
	["comiss", ["x,xm", ""]],
	["cpu_read", ["", "*=14"]],
	["cpu_write", ["", "*=14"]],
	["cpuid", ["", "*=18"]],
	["cqo", ["_", ""]],
	["crc32", ["", "*=32+33"]],
	["ctest", ["", "*=3"]],
	["ctesta", ["", "*=3"]],
	["ctestae", ["", "*=3"]],
	["ctestb", ["", "*=3"]],
	["ctestbe", ["", "*=3"]],
	["ctestc", ["", "*=3"]],
	["cteste", ["", "*=3"]],
	["ctestf", ["", "*=3"]],
	["ctestg", ["", "*=3"]],
	["ctestge", ["", "*=3"]],
	["ctestl", ["", "*=3"]],
	["ctestle", ["", "*=3"]],
	["ctestna", ["", "*=3"]],
	["ctestnae", ["", "*=3"]],
	["ctestnb", ["", "*=3"]],
	["ctestnbe", ["", "*=3"]],
	["ctestnc", ["", "*=3"]],
	["ctestne", ["", "*=3"]],
	["ctestng", ["", "*=3"]],
	["ctestnge", ["", "*=3"]],
	["ctestnl", ["", "*=3"]],
	["ctestnle", ["", "*=3"]],
	["ctestno", ["", "*=3"]],
	["ctestns", ["", "*=3"]],
	["ctestnz", ["", "*=3"]],
	["ctesto", ["", "*=3"]],
	["ctests", ["", "*=3"]],
	["ctestt", ["", "*=3"]],
	["ctestz", ["", "*=3"]],
	["cvtdq2pd", ["x,xm", ""]],
	["cvtdq2ps", ["x,xm", ""]],
	["cvtpd2dq", ["x,xm", ""]],
	["cvtpd2pi", ["", ""]],
	["cvtpd2ps", ["x,xm", ""]],
	["cvtpi2pd", ["", ""]],
	["cvtpi2ps", ["", "*=34"]],
	["cvtps2dq", ["x,xm", ""]],
	["cvtps2pd", ["x,xm", ""]],
	["cvtps2pi", ["", "*=34"]],
	["cvtsd2si", ["g,xm", ""]],
	["cvtsd2ss", ["x,xm", ""]],
	["cvtsi2sd", ["x,gm", ""]],
	["cvtsi2ss", ["x,gm", ""]],
	["cvtss2sd", ["x,xm", ""]],
	["cvtss2si", ["g,xm", ""]],
	["cvttpd2dq", ["x,xm", ""]],
	["cvttpd2pi", ["", ""]],
	["cvttps2dq", ["x,xm", ""]],
	["cvttps2pi", ["", "*=34"]],
	["cvttsd2si", ["g,xm", ""]],
	["cvttss2si", ["g,xm", ""]],
	["cwd", ["_", ""]],
	["cwde", ["_", ""]],
	["daa", ["", "*=0"]],
	["das", ["", "*=0"]],
	["db", ["", "*=35"]],
	["dd", ["", "*=35"]],
	["dec", ["gm", "g=0|g,gm=3"]],
	["div", ["gm", ""]],
	["divpd", ["x,xm", ""]],
	["divps", ["x,xm", ""]],
	["divsd", ["x,xm", ""]],
	["divss", ["x,xm", ""]],
	["dmint", ["", "*=14"]],
	["do", ["", "*=35"]],
	["dppd", ["", "*=16"]],
	["dpps", ["", "*=16"]],
	["dq", ["", "*=35"]],
	["dt", ["", "*=35"]],
	["dw", ["", "*=35"]],
	["dy", ["", "*=35"]],
	["dz", ["", "*=35"]],
	["emms", ["", "*=34"]],
	["encls", ["", "*=36"]],
	["enclu", ["", "*=36"]],
	["enclv", ["", "*=36"]],
	["encodekey128", ["", "*=9"]],
	["encodekey256", ["", "*=9"]],
	["endbr32", ["", "*=24"]],
	["endbr64", ["_", ""]],
	["enqcmd", ["", "*=37+38"]],
	["enqcmds", ["", "*=37+38"]],
	["enter", ["i|i,i", ""]],
	["enterd", ["i|i,i", ""]],
	["enterq", ["i|i,i", ""]],
	["enterw", ["i|i,i", ""]],
	["equ", ["", "*=35"]],
	["erets", ["", "*=39"]],
	["eretu", ["", "*=39"]],
	["extractps", ["", "*=16"]],
	["extrq", ["", "*=40"]],
	["f2xm1", ["_", ""]],
	["fabs", ["_", ""]],
	["fadd", ["_|f|m|f,f", ""]],
	["faddp", ["_|f|f,f", ""]],
	["fbld", ["m", ""]],
	["fbstp", ["m", ""]],
	["fchs", ["_", ""]],
	["fclex", ["_", ""]],
	["fcmovb", ["_|f|f,f", ""]],
	["fcmovbe", ["_|f|f,f", ""]],
	["fcmove", ["_|f|f,f", ""]],
	["fcmovnb", ["_|f|f,f", ""]],
	["fcmovnbe", ["_|f|f,f", ""]],
	["fcmovne", ["_|f|f,f", ""]],
	["fcmovnu", ["_|f|f,f", ""]],
	["fcmovu", ["_|f|f,f", ""]],
	["fcom", ["_|f|m|f,f", ""]],
	["fcomi", ["_|f|f,f", ""]],
	["fcomip", ["_|f|f,f", ""]],
	["fcomp", ["_|f|m|f,f", ""]],
	["fcompp", ["_", ""]],
	["fcos", ["_", ""]],
	["fdecstp", ["_", ""]],
	["fdisi", ["_", ""]],
	["fdiv", ["_|f|m|f,f", ""]],
	["fdivp", ["_|f|f,f", ""]],
	["fdivr", ["_|f|m|f,f", ""]],
	["fdivrp", ["_|f|f,f", ""]],
	["femms", ["", "*=41"]],
	["feni", ["_", ""]],
	["ffree", ["_|f", ""]],
	["ffreep", ["", "*=31"]],
	["fiadd", ["m", ""]],
	["ficom", ["m", ""]],
	["ficomp", ["m", ""]],
	["fidiv", ["m", ""]],
	["fidivr", ["m", ""]],
	["fild", ["m", ""]],
	["fimul", ["m", ""]],
	["fincstp", ["_", ""]],
	["finit", ["_", ""]],
	["fist", ["m", ""]],
	["fistp", ["m", ""]],
	["fisttp", ["m", ""]],
	["fisub", ["m", ""]],
	["fisubr", ["m", ""]],
	["fld", ["_|f|m", ""]],
	["fld1", ["_", ""]],
	["fldcw", ["m", ""]],
	["fldenv", ["m", ""]],
	["fldl2e", ["_", ""]],
	["fldl2t", ["_", ""]],
	["fldlg2", ["_", ""]],
	["fldln2", ["_", ""]],
	["fldpi", ["_", ""]],
	["fldz", ["_", ""]],
	["fmul", ["_|f|m|f,f", ""]],
	["fmulp", ["_|f|f,f", ""]],
	["fnclex", ["_", ""]],
	["fndisi", ["_", ""]],
	["fneni", ["_", ""]],
	["fninit", ["_", ""]],
	["fnop", ["_", ""]],
	["fnsave", ["m", ""]],
	["fnstcw", ["m", ""]],
	["fnstenv", ["m", ""]],
	["fnstsw", ["g|m", ""]],
	["fpatan", ["_", ""]],
	["fprem", ["_", ""]],
	["fprem1", ["_", ""]],
	["fptan", ["_", ""]],
	["frndint", ["_", ""]],
	["frstor", ["m", ""]],
	["fsave", ["m", ""]],
	["fscale", ["_", ""]],
	["fsetpm", ["_", ""]],
	["fsin", ["_", ""]],
	["fsincos", ["_", ""]],
	["fsqrt", ["_", ""]],
	["fst", ["_|f|m", ""]],
	["fstcw", ["m", ""]],
	["fstenv", ["m", ""]],
	["fstp", ["_|f|m", ""]],
	["fstsw", ["g|m", ""]],
	["fsub", ["_|f|m|f,f", ""]],
	["fsubp", ["_|f|f,f", ""]],
	["fsubr", ["_|f|m|f,f", ""]],
	["fsubrp", ["_|f|f,f", ""]],
	["ftst", ["_", ""]],
	["fucom", ["_|f|f,f", ""]],
	["fucomi", ["_|f|f,f", ""]],
	["fucomip", ["_|f|f,f", ""]],
	["fucomp", ["_|f|f,f", ""]],
	["fucompp", ["_", ""]],
	["fwait", ["_", ""]],
	["fxam", ["_", ""]],
	["fxch", ["_|f|f,f", ""]],
	["fxrstor", ["m", ""]],
	["fxrstor64", ["m", ""]],
	["fxsave", ["m", ""]],
	["fxsave64", ["m", ""]],
	["fxtract", ["_", ""]],
	["fyl2x", ["_", ""]],
	["fyl2xp1", ["_", ""]],
	["getsec", ["", "*=18"]],
	["gf2p8affineinvqb", ["", "*=42"]],
	["gf2p8affineqb", ["", "*=42"]],
	["gf2p8mulb", ["", "*=42"]],
	["haddpd", ["x,xm", ""]],
	["haddps", ["x,xm", ""]],
	["hint_nop", ["", "*=31"]],
	["hint_nop0", ["", "*=31"]],
	["hint_nop1", ["", "*=31"]],
	["hint_nop10", ["", "*=31"]],
	["hint_nop11", ["", "*=31"]],
	["hint_nop12", ["", "*=31"]],
	["hint_nop13", ["", "*=31"]],
	["hint_nop14", ["", "*=31"]],
	["hint_nop15", ["", "*=31"]],
	["hint_nop16", ["", "*=31"]],
	["hint_nop17", ["", "*=31"]],
	["hint_nop18", ["", "*=31"]],
	["hint_nop19", ["", "*=31"]],
	["hint_nop2", ["", "*=31"]],
	["hint_nop20", ["", "*=31"]],
	["hint_nop21", ["", "*=31"]],
	["hint_nop22", ["", "*=31"]],
	["hint_nop23", ["", "*=31"]],
	["hint_nop24", ["", "*=31"]],
	["hint_nop25", ["", "*=31"]],
	["hint_nop26", ["", "*=31"]],
	["hint_nop27", ["", "*=31"]],
	["hint_nop28", ["", "*=31"]],
	["hint_nop29", ["", "*=31"]],
	["hint_nop3", ["", "*=31"]],
	["hint_nop30", ["", "*=31"]],
	["hint_nop31", ["", "*=31"]],
	["hint_nop32", ["", "*=31"]],
	["hint_nop33", ["", "*=31"]],
	["hint_nop34", ["", "*=31"]],
	["hint_nop35", ["", "*=31"]],
	["hint_nop36", ["", "*=31"]],
	["hint_nop37", ["", "*=31"]],
	["hint_nop38", ["", "*=31"]],
	["hint_nop39", ["", "*=31"]],
	["hint_nop4", ["", "*=31"]],
	["hint_nop40", ["", "*=31"]],
	["hint_nop41", ["", "*=31"]],
	["hint_nop42", ["", "*=31"]],
	["hint_nop43", ["", "*=31"]],
	["hint_nop44", ["", "*=31"]],
	["hint_nop45", ["", "*=31"]],
	["hint_nop46", ["", "*=31"]],
	["hint_nop47", ["", "*=31"]],
	["hint_nop48", ["", "*=31"]],
	["hint_nop49", ["", "*=31"]],
	["hint_nop5", ["", "*=31"]],
	["hint_nop50", ["", "*=31"]],
	["hint_nop51", ["", "*=31"]],
	["hint_nop52", ["", "*=31"]],
	["hint_nop53", ["", "*=31"]],
	["hint_nop54", ["", "*=31"]],
	["hint_nop55", ["", "*=31"]],
	["hint_nop56", ["", "*=31"]],
	["hint_nop57", ["", "*=31"]],
	["hint_nop58", ["", "*=31"]],
	["hint_nop59", ["", "*=31"]],
	["hint_nop6", ["", "*=31"]],
	["hint_nop60", ["", "*=31"]],
	["hint_nop61", ["", "*=31"]],
	["hint_nop62", ["", "*=31"]],
	["hint_nop63", ["", "*=31"]],
	["hint_nop7", ["", "*=31"]],
	["hint_nop8", ["", "*=31"]],
	["hint_nop9", ["", "*=31"]],
	["hlt", ["", "*=25"]],
	["hreset", ["", "*=43"]],
	["hsubpd", ["x,xm", ""]],
	["hsubps", ["x,xm", ""]],
	["ibts", ["", "*=31"]],
	["icebp", ["", "*=18"]],
	["idiv", ["gm", ""]],
	["imul", ["gm|g,i|g,gm|g,gm,i", "g,g,gm=3"]],
	["in", ["", "*=18"]],
	["inc", ["gm", "g=0|g,gm=3"]],
	["incbin", ["", "*=35"]],
	["incsspd", ["", "*=24"]],
	["incsspq", ["", "*=24"]],
	["insb", ["", "*=18"]],
	["insd", ["", "*=18"]],
	["insertps", ["", "*=16"]],
	["insertq", ["", "*=40"]],
	["insw", ["", "*=18"]],
	["int", ["", "*=18"]],
	["int01", ["", "*=18"]],
	["int03", ["", "*=18"]],
	["int1", ["", "*=18"]],
	["int3", ["", "*=18"]],
	["into", ["", "*=0"]],
	["invd", ["", "*=25"]],
	["invept", ["", "*=23+44"]],
	["invlpg", ["", "*=25"]],
	["invlpga", ["", "*=0+18"]],
	["invpcid", ["", "*=45+46"]],
	["invvpid", ["", "*=23+44"]],
	["iret", ["", "*=18"]],
	["iretd", ["", "*=18"]],
	["iretq", ["", "*=18"]],
	["iretw", ["", "*=18"]],
	["ja", ["i", ""]],
	["jae", ["i", ""]],
	["jb", ["i", ""]],
	["jbe", ["i", ""]],
	["jc", ["i", ""]],
	["jcxz", ["i,g", "i=0"]],
	["je", ["i", ""]],
	["jecxz", ["i", ""]],
	["jg", ["i", ""]],
	["jge", ["i", ""]],
	["jl", ["i", ""]],
	["jle", ["i", ""]],
	["jmp", ["i|m|gm", "-=0"]],
	["jmpabs", ["", "*=47"]],
	["jmpe", ["", "*=18"]],
	["jna", ["i", ""]],
	["jnae", ["i", ""]],
	["jnb", ["i", ""]],
	["jnbe", ["i", ""]],
	["jnc", ["i", ""]],
	["jne", ["i", ""]],
	["jng", ["i", ""]],
	["jnge", ["i", ""]],
	["jnl", ["i", ""]],
	["jnle", ["i", ""]],
	["jno", ["i", ""]],
	["jnp", ["i", ""]],
	["jns", ["i", ""]],
	["jnz", ["i", ""]],
	["jo", ["i", ""]],
	["jp", ["i", ""]],
	["jpe", ["i", ""]],
	["jpo", ["i", ""]],
	["jrcxz", ["i", ""]],
	["js", ["i", ""]],
	["jz", ["i", ""]],
	["kadd", ["", "*=6+7"]],
	["kaddb", ["", "*=6"]],
	["kaddd", ["", "*=7"]],
	["kaddq", ["", "*=7"]],
	["kaddw", ["", "*=6"]],
	["kand", ["", "*=6+7+11"]],
	["kandb", ["", "*=6"]],
	["kandd", ["", "*=7"]],
	["kandn", ["", "*=6+7+11"]],
	["kandnb", ["", "*=6"]],
	["kandnd", ["", "*=7"]],
	["kandnq", ["", "*=7"]],
	["kandnw", ["", "*=11"]],
	["kandq", ["", "*=7"]],
	["kandw", ["", "*=11"]],
	["kmov", ["", "*=6+7+11"]],
	["kmovb", ["", "*=6"]],
	["kmovd", ["", "*=7"]],
	["kmovq", ["", "*=7"]],
	["kmovw", ["", "*=6+11"]],
	["knot", ["", "*=6+7+11"]],
	["knotb", ["", "*=6"]],
	["knotd", ["", "*=7"]],
	["knotq", ["", "*=7"]],
	["knotw", ["", "*=11"]],
	["kor", ["", "*=6+7+11"]],
	["korb", ["", "*=6"]],
	["kord", ["", "*=7"]],
	["korq", ["", "*=7"]],
	["kortest", ["", "*=6+7+11"]],
	["kortestb", ["", "*=6"]],
	["kortestd", ["", "*=7"]],
	["kortestq", ["", "*=7"]],
	["kortestw", ["", "*=11"]],
	["korw", ["", "*=11"]],
	["kshiftl", ["", "*=6+7+11"]],
	["kshiftlb", ["", "*=6"]],
	["kshiftld", ["", "*=7"]],
	["kshiftlq", ["", "*=7"]],
	["kshiftlw", ["", "*=11"]],
	["kshiftr", ["", "*=6+7+11"]],
	["kshiftrb", ["", "*=6"]],
	["kshiftrd", ["", "*=7"]],
	["kshiftrq", ["", "*=7"]],
	["kshiftrw", ["", "*=11"]],
	["kshl", ["", "*=6+7+11"]],
	["kshlb", ["", "*=6"]],
	["kshld", ["", "*=7"]],
	["kshlq", ["", "*=7"]],
	["kshlw", ["", "*=11"]],
	["kshr", ["", "*=6+7+11"]],
	["kshrb", ["", "*=6"]],
	["kshrd", ["", "*=7"]],
	["kshrq", ["", "*=7"]],
	["kshrw", ["", "*=11"]],
	["ktest", ["", "*=6+7"]],
	["ktestb", ["", "*=6"]],
	["ktestd", ["", "*=7"]],
	["ktestq", ["", "*=7"]],
	["ktestw", ["", "*=6"]],
	["kunpck", ["", "*=7+11"]],
	["kunpckbw", ["", "*=11"]],
	["kunpckd", ["", "*=7"]],
	["kunpckdq", ["", "*=7"]],
	["kunpckq", ["", "*=7"]],
	["kunpckw", ["", "*=11"]],
	["kunpckwd", ["", "*=7"]],
	["kxnor", ["", "*=6+7+11"]],
	["kxnorb", ["", "*=6"]],
	["kxnord", ["", "*=7"]],
	["kxnorq", ["", "*=7"]],
	["kxnorw", ["", "*=11"]],
	["kxor", ["", "*=6+7+11"]],
	["kxorb", ["", "*=6"]],
	["kxord", ["", "*=7"]],
	["kxorq", ["", "*=7"]],
	["kxorw", ["", "*=11"]],
	["lahf", ["_", ""]],
	["lar", ["", "*=18"]],
	["lddqu", ["x,m", ""]],
	["ldmxcsr", ["m", ""]],
	["lds", ["", "*=0"]],
	["ldtilecfg", ["", "*=48"]],
	["lea", ["g,i|g,m", ""]],
	["leave", ["_", ""]],
	["leaved", ["_", ""]],
	["leaveq", ["_", ""]],
	["leavew", ["_", ""]],
	["les", ["", "*=0"]],
	["lfence", ["_", ""]],
	["lfs", ["", "*=18"]],
	["lgdt", ["", "*=25"]],
	["lgs", ["", "*=18"]],
	["lidt", ["", "*=25"]],
	["lkgs", ["", "*=49"]],
	["lldt", ["", "*=25"]],
	["llwpcb", ["", "*=50"]],
	["lmsw", ["", "*=25"]],
	["loadall", ["", "*=31"]],
	["loadall286", ["", "*=31"]],
	["loadiwkey", ["", "*=9"]],
	["lodsb", ["_", ""]],
	["lodsd", ["_", ""]],
	["lodsq", ["_", ""]],
	["lodsw", ["_", ""]],
	["loop", ["i|i,g", ""]],
	["loopd", ["i", ""]],
	["loope", ["i|i,g", ""]],
	["looped", ["i", ""]],
	["loopeq", ["i", ""]],
	["loopew", ["", "*=0"]],
	["loopne", ["i|i,g", ""]],
	["loopned", ["i", ""]],
	["loopneq", ["i", ""]],
	["loopnew", ["", "*=0"]],
	["loopnz", ["i|i,g", ""]],
	["loopnzd", ["i", ""]],
	["loopnzq", ["i", ""]],
	["loopnzw", ["", "*=0"]],
	["loopq", ["i", ""]],
	["loopw", ["", "*=0"]],
	["loopz", ["i|i,g", ""]],
	["loopzd", ["i", ""]],
	["loopzq", ["i", ""]],
	["loopzw", ["", "*=0"]],
	["lsl", ["", "*=18"]],
	["lss", ["", "*=18"]],
	["ltr", ["", "*=25"]],
	["lwpins", ["", "*=50"]],
	["lwpval", ["", "*=50"]],
	["lzcnt", ["", "*=51+52"]],
	["maskmovdqu", ["x,x", ""]],
	["maskmovq", ["", "*=34"]],
	["maxpd", ["x,xm", ""]],
	["maxps", ["x,xm", ""]],
	["maxsd", ["x,xm", ""]],
	["maxss", ["x,xm", ""]],
	["mfence", ["_", ""]],
	["minpd", ["x,xm", ""]],
	["minps", ["x,xm", ""]],
	["minsd", ["x,xm", ""]],
	["minss", ["x,xm", ""]],
	["monitor", ["", "*=53"]],
	["monitord", ["", "*=53"]],
	["monitorq", ["", "*=53"]],
	["monitorw", ["", "*=53"]],
	["monitorx", ["", "*=54"]],
	["montmul", ["", "*=18"]],
	["mov", ["g,i|g,m|m,g|g,gm|gm,g|gm,i", "-,-=6+7+11|-,g=6+7+11+14+18+25|-,m=18|g,-=6+7+11+14+18+25|m,-=6+7+18"]],
	["movabs", ["g,i|g,m|m,g", ""]],
	["movapd", ["x,xm|xm,x", ""]],
	["movaps", ["x,xm|xm,x", ""]],
	["movb", ["", "*=6"]],
	["movbe", ["", "*=55+56"]],
	["movd", ["m,x|x,m|gm,x|x,gm", "-,-=7|-,g=7|g,-=7|m,-=7|-,gm=34|gm,-=34"]],
	["movddup", ["x,xm", ""]],
	["movdir64b", ["", "*=57+58"]],
	["movdiri", ["", "*=59+60"]],
	["movdq2q", ["", ""]],
	["movdqa", ["x,xm|xm,x", ""]],
	["movdqu", ["x,xm|xm,x", ""]],
	["movhlps", ["x,x", ""]],
	["movhpd", ["m,x|x,m", ""]],
	["movhps", ["m,x|x,m", ""]],
	["movlhps", ["x,x", ""]],
	["movlpd", ["m,x|x,m", ""]],
	["movlps", ["m,x|x,m", ""]],
	["movmskpd", ["g,x", ""]],
	["movmskps", ["g,x", ""]],
	["movntdq", ["m,x", ""]],
	["movntdqa", ["", "*=16"]],
	["movnti", ["m,g", ""]],
	["movntpd", ["m,x", ""]],
	["movntps", ["m,x", ""]],
	["movntq", ["", "*=34"]],
	["movntsd", ["", "*=40"]],
	["movntss", ["", "*=40"]],
	["movq", ["m,x|x,m|x,x|gm,x|x,gm", "-,-=7+34|-,g=7|g,-=7|m,-=7|-,gm=34|gm,-=34"]],
	["movq2dq", ["", ""]],
	["movrs", ["", "*=3+61"]],
	["movsb", ["_", ""]],
	["movsd", ["_|x,xm|xm,x", ""]],
	["movshdup", ["x,xm", ""]],
	["movsldup", ["x,xm", ""]],
	["movsq", ["_", ""]],
	["movss", ["x,xm|xm,x", ""]],
	["movsw", ["_", ""]],
	["movsx", ["g,g|g,gm", ""]],
	["movsxb", ["g,g|g,gm", ""]],
	["movsxd", ["g,g|g,gm", ""]],
	["movsxw", ["g,g|g,gm", ""]],
	["movupd", ["x,xm|xm,x", ""]],
	["movups", ["x,xm|xm,x", ""]],
	["movw", ["", "*=6+11"]],
	["movzx", ["g,gm", ""]],
	["movzxb", ["g,gm", ""]],
	["movzxd", ["g,gm", ""]],
	["movzxw", ["g,gm", ""]],
	["mpsadbw", ["", "*=16"]],
	["mul", ["gm|g,i|g,gm|g,gm,i", "g,g,gm=3+19"]],
	["mulpd", ["x,xm", ""]],
	["mulps", ["x,xm", ""]],
	["mulsd", ["x,xm", ""]],
	["mulss", ["x,xm", ""]],
	["mulx", ["", "*=19"]],
	["mwait", ["", "*=53"]],
	["mwaitx", ["", "*=54"]],
	["neg", ["gm", "g,gm=3"]],
	["nop", ["_|gm", "i,g,gm=31"]],
	["nop2", ["_", ""]],
	["not", ["gm", "-=6+7+11|-,-=6+7+11|g,gm=3"]],
	["notb", ["", "*=6"]],
	["notd", ["", "*=7"]],
	["notq", ["", "*=7"]],
	["notw", ["", "*=11"]],
	["or", ["g,i|g,gm|gm,g|gm,i", "-,-=6+7+11|-,-,-=6+7+11|g,g,gm=3|g,gm,g=3|g,gm,i=3"]],
	["orb", ["", "*=6"]],
	["ord", ["", "*=7"]],
	["orpd", ["x,xm", ""]],
	["orps", ["x,xm", ""]],
	["orq", ["", "*=7"]],
	["ortest", ["", "*=6+7+11"]],
	["ortestb", ["", "*=6"]],
	["ortestd", ["", "*=7"]],
	["ortestq", ["", "*=7"]],
	["ortestw", ["", "*=11"]],
	["orw", ["", "*=11"]],
	["out", ["", "*=18"]],
	["outsb", ["", "*=18"]],
	["outsd", ["", "*=18"]],
	["outsw", ["", "*=18"]],
	["pabsb", ["", "*=62+63"]],
	["pabsd", ["", "*=62+63"]],
	["pabsw", ["", "*=62+63"]],
	["packssdw", ["x,xm", "-,-=34"]],
	["packsswb", ["x,xm", "-,-=34"]],
	["packusdw", ["", "*=16"]],
	["packuswb", ["x,xm", "-,-=34"]],
	["paddb", ["x,xm", "-,-=34"]],
	["paddd", ["x,xm", "-,-=34"]],
	["paddq", ["x,xm", "-,-=34"]],
	["paddsb", ["x,xm", "-,-=34"]],
	["paddsiw", ["", "*=34"]],
	["paddsw", ["x,xm", "-,-=34"]],
	["paddusb", ["x,xm", "-,-=34"]],
	["paddusw", ["x,xm", "-,-=34"]],
	["paddw", ["x,xm", "-,-=34"]],
	["palignr", ["", "*=62+63"]],
	["pand", ["x,xm", "-,-=34"]],
	["pandn", ["x,xm", "-,-=34"]],
	["pause", ["_", ""]],
	["paveb", ["", "*=34"]],
	["pavgb", ["x,xm", "-,-=34"]],
	["pavgusb", ["", "*=41"]],
	["pavgw", ["x,xm", "-,-=34"]],
	["pblendvb", ["", "*=16"]],
	["pblendw", ["", "*=16"]],
	["pbndkb", ["", "*=64"]],
	["pclmulhqhqdq", ["", "*=8"]],
	["pclmulhqlqdq", ["", "*=8"]],
	["pclmullqhqdq", ["", "*=8"]],
	["pclmullqlqdq", ["", "*=8"]],
	["pclmulqdq", ["", "*=8"]],
	["pcmpeqb", ["x,xm", "-,-=34"]],
	["pcmpeqd", ["x,xm", "-,-=34"]],
	["pcmpeqq", ["", "*=16"]],
	["pcmpeqw", ["x,xm", "-,-=34"]],
	["pcmpestri", ["", "*=32"]],
	["pcmpestrm", ["", "*=32"]],
	["pcmpgtb", ["x,xm", "-,-=34"]],
	["pcmpgtd", ["x,xm", "-,-=34"]],
	["pcmpgtq", ["", "*=32"]],
	["pcmpgtw", ["x,xm", "-,-=34"]],
	["pcmpistri", ["", "*=32"]],
	["pcmpistrm", ["", "*=32"]],
	["pcommit", ["", "*=14"]],
	["pconfig", ["", "*=65"]],
	["pdep", ["", "*=19"]],
	["pdistib", ["", "*=34"]],
	["pext", ["", "*=19"]],
	["pextrb", ["", "*=16"]],
	["pextrd", ["", "*=16"]],
	["pextrq", ["", "*=16"]],
	["pextrw", ["g,x,i", "g,-,i=34|m,x,i=16"]],
	["pf2id", ["", "*=41"]],
	["pf2iw", ["", "*=41"]],
	["pfacc", ["", "*=41"]],
	["pfadd", ["", "*=41"]],
	["pfcmpeq", ["", "*=41"]],
	["pfcmpge", ["", "*=41"]],
	["pfcmpgt", ["", "*=41"]],
	["pfmax", ["", "*=41"]],
	["pfmin", ["", "*=41"]],
	["pfmul", ["", "*=41"]],
	["pfnacc", ["", "*=41"]],
	["pfpnacc", ["", "*=41"]],
	["pfrcp", ["", "*=41"]],
	["pfrcpit1", ["", "*=41"]],
	["pfrcpit2", ["", "*=41"]],
	["pfrcpv", ["", "*=41"]],
	["pfrsqit1", ["", "*=41"]],
	["pfrsqrt", ["", "*=41"]],
	["pfrsqrtv", ["", "*=41"]],
	["pfsub", ["", "*=41"]],
	["pfsubr", ["", "*=41"]],
	["phaddd", ["", "*=62+63"]],
	["phaddsw", ["", "*=62+63"]],
	["phaddw", ["", "*=62+63"]],
	["phminposuw", ["", "*=16"]],
	["phsubd", ["", "*=62+63"]],
	["phsubsw", ["", "*=62+63"]],
	["phsubw", ["", "*=62+63"]],
	["pi2fd", ["", "*=41"]],
	["pi2fw", ["", "*=41"]],
	["pinsrb", ["", "*=16"]],
	["pinsrd", ["", "*=16"]],
	["pinsrq", ["", "*=16"]],
	["pinsrw", ["x,g,i|x,m,i", "-,g,i=34|-,m,i=34|-,gm,i=34"]],
	["pmachriw", ["", "*=34"]],
	["pmaddubsw", ["", "*=62+63"]],
	["pmaddwd", ["x,xm", "-,-=34"]],
	["pmagw", ["", "*=34"]],
	["pmaxsb", ["", "*=16"]],
	["pmaxsd", ["", "*=16"]],
	["pmaxsw", ["x,xm", "-,-=34"]],
	["pmaxub", ["x,xm", "-,-=34"]],
	["pmaxud", ["", "*=16"]],
	["pmaxuw", ["", "*=16"]],
	["pminsb", ["", "*=16"]],
	["pminsd", ["", "*=16"]],
	["pminsw", ["x,xm", "-,-=34"]],
	["pminub", ["x,xm", "-,-=34"]],
	["pminud", ["", "*=16"]],
	["pminuw", ["", "*=16"]],
	["pmovmskb", ["g,x", "g,-=34"]],
	["pmovsxbd", ["", "*=16"]],
	["pmovsxbq", ["", "*=16"]],
	["pmovsxbw", ["", "*=16"]],
	["pmovsxdq", ["", "*=16"]],
	["pmovsxwd", ["", "*=16"]],
	["pmovsxwq", ["", "*=16"]],
	["pmovzxbd", ["", "*=16"]],
	["pmovzxbq", ["", "*=16"]],
	["pmovzxbw", ["", "*=16"]],
	["pmovzxdq", ["", "*=16"]],
	["pmovzxwd", ["", "*=16"]],
	["pmovzxwq", ["", "*=16"]],
	["pmuldq", ["", "*=16"]],
	["pmulhriw", ["", "*=34"]],
	["pmulhrsw", ["", "*=62+63"]],
	["pmulhrwa", ["", "*=41"]],
	["pmulhrwc", ["", "*=34"]],
	["pmulhuw", ["x,xm", "-,-=34"]],
	["pmulhw", ["x,xm", "-,-=34"]],
	["pmulld", ["", "*=16"]],
	["pmullw", ["x,xm", "-,-=34"]],
	["pmuludq", ["x,xm", ""]],
	["pmvgezb", ["", "*=34"]],
	["pmvlzb", ["", "*=34"]],
	["pmvnzb", ["", "*=34"]],
	["pmvzb", ["", "*=34"]],
	["pop", ["g|gm", "-=0+18+31+47|g,g=47"]],
	["pop2", ["", "*=47"]],
	["pop2p", ["", "*=47"]],
	["popa", ["", "*=0"]],
	["popad", ["", "*=0"]],
	["popaw", ["", "*=0"]],
	["popcnt", ["", "*=3+66"]],
	["popf", ["_", ""]],
	["popfd", ["_", ""]],
	["popfq", ["_", ""]],
	["popfw", ["_", ""]],
	["popp", ["", "*=47"]],
	["por", ["x,xm", "-,-=34"]],
	["prefetch", ["", "*=41"]],
	["prefetchit0", ["", "*=67"]],
	["prefetchit1", ["", "*=67"]],
	["prefetchnta", ["m", ""]],
	["prefetchrst2", ["", "*=68"]],
	["prefetcht0", ["m", ""]],
	["prefetcht1", ["m", ""]],
	["prefetcht2", ["m", ""]],
	["prefetchw", ["", "*=41"]],
	["prefetchwt1", ["", "*=69"]],
	["psadbw", ["x,xm", "-,-=34"]],
	["pshufb", ["", "*=62+63"]],
	["pshufd", ["x,m,i|x,x,i", ""]],
	["pshufhw", ["x,m,i|x,x,i", ""]],
	["pshuflw", ["x,m,i|x,x,i", ""]],
	["pshufw", ["", "*=34"]],
	["psignb", ["", "*=62+63"]],
	["psignd", ["", "*=62+63"]],
	["psignw", ["", "*=62+63"]],
	["pslld", ["x,i|x,xm", "-,-=34|-,i=34"]],
	["pslldq", ["x,i", ""]],
	["psllq", ["x,i|x,xm", "-,-=34|-,i=34"]],
	["psllw", ["x,i|x,xm", "-,-=34|-,i=34"]],
	["psrad", ["x,i|x,xm", "-,-=34|-,i=34"]],
	["psraw", ["x,i|x,xm", "-,-=34|-,i=34"]],
	["psrld", ["x,i|x,xm", "-,-=34|-,i=34"]],
	["psrldq", ["x,i", ""]],
	["psrlq", ["x,i|x,xm", "-,-=34|-,i=34"]],
	["psrlw", ["x,i|x,xm", "-,-=34|-,i=34"]],
	["psubb", ["x,xm", "-,-=34"]],
	["psubd", ["x,xm", "-,-=34"]],
	["psubq", ["x,xm", ""]],
	["psubsb", ["x,xm", "-,-=34"]],
	["psubsiw", ["", "*=34"]],
	["psubsw", ["x,xm", "-,-=34"]],
	["psubusb", ["x,xm", "-,-=34"]],
	["psubusw", ["x,xm", "-,-=34"]],
	["psubw", ["x,xm", "-,-=34"]],
	["pswapd", ["", "*=41"]],
	["ptest", ["", "*=16"]],
	["ptwrite", ["", "*=70"]],
	["punpckhbw", ["x,xm", "-,-=34"]],
	["punpckhdq", ["x,xm", "-,-=34"]],
	["punpckhqdq", ["x,xm", ""]],
	["punpckhwd", ["x,xm", "-,-=34"]],
	["punpcklbw", ["x,xm", "-,-=34"]],
	["punpckldq", ["x,xm", "-,-=34"]],
	["punpcklqdq", ["x,xm", ""]],
	["punpcklwd", ["x,xm", "-,-=34"]],
	["push", ["g|i|gm", "-=0+18+47|g,g=47"]],
	["push2", ["", "*=47"]],
	["push2p", ["", "*=47"]],
	["pusha", ["", "*=0"]],
	["pushad", ["", "*=0"]],
	["pushaw", ["", "*=0"]],
	["pushf", ["_", ""]],
	["pushfd", ["_", ""]],
	["pushfq", ["_", ""]],
	["pushfw", ["_", ""]],
	["pushp", ["", "*=47"]],
	["pvalidate", ["", "*=23"]],
	["pxor", ["x,xm", "-,-=34"]],
	["rcl", ["gm,g|gm,i", "g,gm,g=3|g,gm,i=3"]],
	["rcpps", ["x,xm", ""]],
	["rcpss", ["x,xm", ""]],
	["rcr", ["gm,g|gm,i", "g,gm,g=3|g,gm,i=3"]],
	["rdfsbase", ["", "*=18"]],
	["rdgsbase", ["", "*=18"]],
	["rdm", ["", "*=14"]],
	["rdmsr", ["", "*=25+71"]],
	["rdmsrlist", ["", "*=72"]],
	["rdpid", ["", "*=73"]],
	["rdpkru", ["", "*=74"]],
	["rdpmc", ["", "*=18"]],
	["rdrand", ["", "*=75"]],
	["rdseed", ["", "*=76"]],
	["rdshr", ["", "*=77"]],
	["rdsspd", ["", "*=24"]],
	["rdsspq", ["", "*=24"]],
	["rdtsc", ["_", ""]],
	["rdtscp", ["_", ""]],
	["resb", ["", "*=35"]],
	["resd", ["", "*=35"]],
	["reso", ["", "*=35"]],
	["resq", ["", "*=35"]],
	["rest", ["", "*=35"]],
	["resw", ["", "*=35"]],
	["resy", ["", "*=35"]],
	["resz", ["", "*=35"]],
	["ret", ["_|i", ""]],
	["retd", ["", "*=0"]],
	["retf", ["_|i", ""]],
	["retfd", ["_|i", ""]],
	["retfq", ["_|i", ""]],
	["retfw", ["_|i", ""]],
	["retn", ["_|i", ""]],
	["retnd", ["", "*=0"]],
	["retnq", ["_|i", ""]],
	["retnw", ["_|i", ""]],
	["retq", ["_|i", ""]],
	["retw", ["_|i", ""]],
	["rmpadjust", ["", "*=23"]],
	["rol", ["gm,g|gm,i", "g,i=19|g,gm,g=3|g,gm,i=3+19"]],
	["rolx", ["", "*=19"]],
	["ror", ["gm,g|gm,i", "g,gm,g=3|g,gm,i=3+19"]],
	["rorx", ["", "*=19"]],
	["roundpd", ["", "*=16"]],
	["roundps", ["", "*=16"]],
	["roundsd", ["", "*=16"]],
	["roundss", ["", "*=16"]],
	["rsdc", ["", "*=77"]],
	["rsldt", ["", "*=77"]],
	["rsm", ["", "*=77"]],
	["rsqrtps", ["x,xm", ""]],
	["rsqrtss", ["x,xm", ""]],
	["rstorssp", ["", "*=24"]],
	["rsts", ["", "*=77"]],
	["sahf", ["_", ""]],
	["sal", ["gm,g|gm,i", "g,g=19|g,gm,g=3+19|g,gm,i=3"]],
	["salc", ["", "*=31"]],
	["salx", ["", "*=19"]],
	["sar", ["gm,g|gm,i", "g,g=19|g,gm,g=3+19|g,gm,i=3"]],
	["sarx", ["", "*=19"]],
	["saveprevssp", ["", "*=24"]],
	["sbb", ["g,i|g,gm|gm,g|gm,i", "g,g,gm=3|g,gm,g=3|g,gm,i=3"]],
	["scasb", ["_", ""]],
	["scasd", ["_", ""]],
	["scasq", ["_", ""]],
	["scasw", ["_", ""]],
	["senduipi", ["", "*=26"]],
	["serialize", ["", "*=78"]],
	["seta", ["gm", "g=3"]],
	["setae", ["gm", "g=3"]],
	["setaezu", ["", "*=3"]],
	["setazu", ["", "*=3"]],
	["setb", ["gm", "g=3"]],
	["setbe", ["gm", "g=3"]],
	["setbezu", ["", "*=3"]],
	["setbzu", ["", "*=3"]],
	["setc", ["gm", "g=3"]],
	["setczu", ["", "*=3"]],
	["sete", ["gm", "g=3"]],
	["setezu", ["", "*=3"]],
	["setg", ["gm", "g=3"]],
	["setge", ["gm", "g=3"]],
	["setgezu", ["", "*=3"]],
	["setgzu", ["", "*=3"]],
	["setl", ["gm", "g=3"]],
	["setle", ["gm", "g=3"]],
	["setlezu", ["", "*=3"]],
	["setlzu", ["", "*=3"]],
	["setna", ["gm", "g=3"]],
	["setnae", ["gm", "g=3"]],
	["setnaezu", ["", "*=3"]],
	["setnazu", ["", "*=3"]],
	["setnb", ["gm", "g=3"]],
	["setnbe", ["gm", "g=3"]],
	["setnbezu", ["", "*=3"]],
	["setnbzu", ["", "*=3"]],
	["setnc", ["gm", "g=3"]],
	["setnczu", ["", "*=3"]],
	["setne", ["gm", "g=3"]],
	["setnezu", ["", "*=3"]],
	["setng", ["gm", "g=3"]],
	["setnge", ["gm", "g=3"]],
	["setngezu", ["", "*=3"]],
	["setngzu", ["", "*=3"]],
	["setnl", ["gm", "g=3"]],
	["setnle", ["gm", "g=3"]],
	["setnlezu", ["", "*=3"]],
	["setnlzu", ["", "*=3"]],
	["setno", ["gm", "g=3"]],
	["setnozu", ["", "*=3"]],
	["setnp", ["gm", "g=3"]],
	["setnpzu", ["", "*=3"]],
	["setns", ["gm", "g=3"]],
	["setnszu", ["", "*=3"]],
	["setnz", ["gm", "g=3"]],
	["setnzzu", ["", "*=3"]],
	["seto", ["gm", "g=3"]],
	["setozu", ["", "*=3"]],
	["setp", ["gm", "g=3"]],
	["setpe", ["gm", "g=3"]],
	["setpezu", ["", "*=3"]],
	["setpo", ["gm", "g=3"]],
	["setpozu", ["", "*=3"]],
	["setpzu", ["", "*=3"]],
	["sets", ["gm", "g=3"]],
	["setssbsy", ["", "*=24"]],
	["setszu", ["", "*=3"]],
	["setz", ["gm", "g=3"]],
	["setzzu", ["", "*=3"]],
	["sfence", ["_", ""]],
	["sgdt", ["", "*=18"]],
	["sha1msg1", ["", "*=79"]],
	["sha1msg2", ["", "*=79"]],
	["sha1nexte", ["", "*=79"]],
	["sha1rnds4", ["", "*=79"]],
	["sha256msg1", ["", "*=79"]],
	["sha256msg2", ["", "*=79"]],
	["sha256rnds2", ["", "*=79"]],
	["shiftl", ["", "*=6+7+11"]],
	["shiftlb", ["", "*=6"]],
	["shiftld", ["", "*=7"]],
	["shiftlq", ["", "*=7"]],
	["shiftlw", ["", "*=11"]],
	["shiftr", ["", "*=6+7+11"]],
	["shiftrb", ["", "*=6"]],
	["shiftrd", ["", "*=7"]],
	["shiftrq", ["", "*=7"]],
	["shiftrw", ["", "*=11"]],
	["shl", ["gm,g|gm,i", "g,g=19|-,-,i=6+7+11|g,gm,g=3+19|g,gm,i=3"]],
	["shlb", ["", "*=6"]],
	["shld", ["gm,g,g|gm,g,i", "-,-,i=7|g,gm,g,g=3|g,gm,g,i=3"]],
	["shlq", ["", "*=7"]],
	["shlw", ["", "*=11"]],
	["shlx", ["", "*=19"]],
	["shr", ["gm,g|gm,i", "g,g=19|-,-,i=6+7+11|g,gm,g=3+19|g,gm,i=3"]],
	["shrb", ["", "*=6"]],
	["shrd", ["gm,g,g|gm,g,i", "-,-,i=7|g,gm,g,g=3|g,gm,g,i=3"]],
	["shrq", ["", "*=7"]],
	["shrw", ["", "*=11"]],
	["shrx", ["", "*=19"]],
	["shufpd", ["x,xm,i", ""]],
	["shufps", ["x,xm,i", ""]],
	["sidt", ["", "*=18"]],
	["skinit", ["_", ""]],
	["sldt", ["", "*=18"]],
	["slwpcb", ["", "*=50"]],
	["smint", ["", "*=14"]],
	["smintold", ["", "*=14"]],
	["smsw", ["", "*=18"]],
	["sqrtpd", ["x,xm", ""]],
	["sqrtps", ["x,xm", ""]],
	["sqrtsd", ["x,xm", ""]],
	["sqrtss", ["x,xm", ""]],
	["stac", ["", "*=20"]],
	["stc", ["_", ""]],
	["std", ["_", ""]],
	["stgi", ["", "*=23"]],
	["sti", ["", "*=18"]],
	["stmxcsr", ["m", ""]],
	["stosb", ["_", ""]],
	["stosd", ["_", ""]],
	["stosq", ["_", ""]],
	["stosw", ["_", ""]],
	["str", ["", "*=18"]],
	["sttilecfg", ["", "*=48"]],
	["stui", ["", "*=26"]],
	["sub", ["g,i|g,gm|gm,g|gm,i", "g,g,gm=3|g,gm,g=3|g,gm,i=3"]],
	["subpd", ["x,xm", ""]],
	["subps", ["x,xm", ""]],
	["subsd", ["x,xm", ""]],
	["subss", ["x,xm", ""]],
	["svdc", ["", "*=77"]],
	["svldt", ["", "*=77"]],
	["svts", ["", "*=77"]],
	["swapgs", ["", "*=18"]],
	["syscall", ["", "*=18"]],
	["sysenter", ["", "*=18"]],
	["sysexit", ["", "*=25"]],
	["sysret", ["", "*=25"]],
	["t1mskc", ["", "*=15"]],
	["t2rpntlvwz0", ["", "*=80"]],
	["t2rpntlvwz0rs", ["", "*=80"]],
	["t2rpntlvwz0rst1", ["", "*=80"]],
	["t2rpntlvwz0t1", ["", "*=80"]],
	["t2rpntlvwz1", ["", "*=80"]],
	["t2rpntlvwz1rs", ["", "*=80"]],
	["t2rpntlvwz1rst1", ["", "*=80"]],
	["t2rpntlvwz1t1", ["", "*=80"]],
	["tcmmimfp16ps", ["", "*=80"]],
	["tcmmrlfp16ps", ["", "*=80"]],
	["tconjtcmmimfp16ps", ["", "*=80"]],
	["tconjtfp16", ["", "*=80"]],
	["tcvtrowd2ps", ["", "*=3"]],
	["tcvtrowps2bf16h", ["", "*=3"]],
	["tcvtrowps2bf16l", ["", "*=3"]],
	["tcvtrowps2phh", ["", "*=3"]],
	["tcvtrowps2phl", ["", "*=3"]],
	["tdpbf16ps", ["", "*=81"]],
	["tdpbf8ps", ["", "*=80"]],
	["tdpbhf8ps", ["", "*=80"]],
	["tdpbssd", ["", "*=82"]],
	["tdpbsud", ["", "*=82"]],
	["tdpbusd", ["", "*=82"]],
	["tdpbuud", ["", "*=82"]],
	["tdpfp16ps", ["", "*=83"]],
	["tdphbf8ps", ["", "*=80"]],
	["tdphf8ps", ["", "*=80"]],
	["test", ["g,i|gm,g|gm,i", "-,-=6+7"]],
	["testb", ["", "*=6"]],
	["testd", ["", "*=7"]],
	["testq", ["", "*=7"]],
	["testui", ["", "*=26"]],
	["testw", ["", "*=6"]],
	["tileloadd", ["", "*=84"]],
	["tileloaddrs", ["", "*=84"]],
	["tileloaddrst1", ["", "*=84"]],
	["tileloaddt1", ["", "*=84"]],
	["tilemovrow", ["", "*=3"]],
	["tilerelease", ["", "*=48"]],
	["tilestored", ["", "*=84"]],
	["tilezero", ["", "*=48"]],
	["tmmultf32ps", ["", "*=80"]],
	["tpause", ["", "*=85"]],
	["ttcmmimfp16ps", ["", "*=80"]],
	["ttcmmrlfp16ps", ["", "*=80"]],
	["ttdpbf16ps", ["", "*=80"]],
	["ttdpfp16ps", ["", "*=80"]],
	["ttmmultf32ps", ["", "*=80"]],
	["ttransposed", ["", "*=80"]],
	["tzcnt", ["", "*=13+86"]],
	["tzmsk", ["", "*=15"]],
	["ucomisd", ["x,xm", ""]],
	["ucomiss", ["x,xm", ""]],
	["ud0", ["_|g,gm", ""]],
	["ud1", ["_|g,gm", ""]],
	["ud2", ["_|g,gm", ""]],
	["ud2a", ["_|g,gm", ""]],
	["ud2b", ["_|g,gm", ""]],
	["udb", ["_", ""]],
	["uiret", ["", "*=26"]],
	["umonitor", ["", "*=85"]],
	["umov", ["", "*=31"]],
	["umwait", ["", "*=85"]],
	["unpck", ["", "*=7+11"]],
	["unpckbw", ["", "*=11"]],
	["unpckd", ["", "*=7"]],
	["unpckdq", ["", "*=7"]],
	["unpckhpd", ["x,xm", ""]],
	["unpckhps", ["x,xm", ""]],
	["unpcklpd", ["x,xm", ""]],
	["unpcklps", ["x,xm", ""]],
	["unpckq", ["", "*=7"]],
	["unpckw", ["", "*=11"]],
	["unpckwd", ["", "*=7"]],
	["urdmsr", ["", "*=3+18+80"]],
	["uwrmsr", ["", "*=3+18+80"]],
	["v4dpwssd", ["", "*=87"]],
	["v4dpwssds", ["", "*=87"]],
	["v4fmaddps", ["", "*=88"]],
	["v4fmaddss", ["", "*=88"]],
	["v4fnmaddps", ["", "*=88"]],
	["v4fnmaddss", ["", "*=88"]],
	["vaddbf16", ["", "*=89"]],
	["vaddpd", ["", "*=90+91+92"]],
	["vaddph", ["", "*=93+94"]],
	["vaddps", ["", "*=90+91+92"]],
	["vaddsd", ["", "*=90+92"]],
	["vaddsh", ["", "*=95"]],
	["vaddss", ["", "*=90+92"]],
	["vaddsubpd", ["", "*=90"]],
	["vaddsubps", ["", "*=90"]],
	["vaesdec", ["", "*=90+96+97+98"]],
	["vaesdeclast", ["", "*=90+96+97+98"]],
	["vaesenc", ["", "*=90+96+97+98"]],
	["vaesenclast", ["", "*=90+96+97+98"]],
	["vaesimc", ["", "*=90"]],
	["vaeskeygenassist", ["", "*=90"]],
	["valignd", ["", "*=91+92"]],
	["valignq", ["", "*=91+92"]],
	["vandnpd", ["", "*=90+99+100"]],
	["vandnps", ["", "*=90+99+100"]],
	["vandpd", ["", "*=90+99+100"]],
	["vandps", ["", "*=90+99+100"]],
	["vbcstnebf162ps", ["", "*=101"]],
	["vbcstnebf16ps", ["", "*=101"]],
	["vbcstnesh2ps", ["", "*=101"]],
	["vblendmpd", ["", "*=91+92"]],
	["vblendmps", ["", "*=91+92"]],
	["vblendpd", ["", "*=90"]],
	["vblendps", ["", "*=90"]],
	["vblendvpd", ["", "*=90"]],
	["vblendvps", ["", "*=90"]],
	["vbroadcastf128", ["", "*=90"]],
	["vbroadcastf32x2", ["", "*=99+100"]],
	["vbroadcastf32x4", ["", "*=91+92"]],
	["vbroadcastf32x8", ["", "*=100"]],
	["vbroadcastf64x2", ["", "*=99+100"]],
	["vbroadcastf64x4", ["", "*=92"]],
	["vbroadcasti128", ["", "*=102"]],
	["vbroadcasti32x2", ["", "*=99+100"]],
	["vbroadcasti32x4", ["", "*=91+92"]],
	["vbroadcasti32x8", ["", "*=100"]],
	["vbroadcasti64x2", ["", "*=99+100"]],
	["vbroadcasti64x4", ["", "*=92"]],
	["vbroadcastsd", ["", "*=90+91+92+102"]],
	["vbroadcastss", ["", "*=90+91+92+102"]],
	["vcmpbf16", ["", "*=89"]],
	["vcmpeq_oqpd", ["", "*=91+92"]],
	["vcmpeq_oqps", ["", "*=91+92"]],
	["vcmpeq_oqsd", ["", "*=92"]],
	["vcmpeq_oqss", ["", "*=92"]],
	["vcmpeq_ospd", ["", "*=90+91+92"]],
	["vcmpeq_osps", ["", "*=90+91+92"]],
	["vcmpeq_ossd", ["", "*=90+92"]],
	["vcmpeq_osss", ["", "*=90+92"]],
	["vcmpeq_uqpd", ["", "*=90+91+92"]],
	["vcmpeq_uqps", ["", "*=90+91+92"]],
	["vcmpeq_uqsd", ["", "*=90+92"]],
	["vcmpeq_uqss", ["", "*=90+92"]],
	["vcmpeq_uspd", ["", "*=90+91+92"]],
	["vcmpeq_usps", ["", "*=90+91+92"]],
	["vcmpeq_ussd", ["", "*=90+92"]],
	["vcmpeq_usss", ["", "*=90+92"]],
	["vcmpeqpd", ["", "*=90+91+92"]],
	["vcmpeqps", ["", "*=90+91+92"]],
	["vcmpeqsd", ["", "*=90+92"]],
	["vcmpeqss", ["", "*=90+92"]],
	["vcmpfalse_oqpd", ["", "*=90+91+92"]],
	["vcmpfalse_oqps", ["", "*=90+91+92"]],
	["vcmpfalse_oqsd", ["", "*=90+92"]],
	["vcmpfalse_oqss", ["", "*=90+92"]],
	["vcmpfalse_ospd", ["", "*=90+91+92"]],
	["vcmpfalse_osps", ["", "*=90+91+92"]],
	["vcmpfalse_ossd", ["", "*=90+92"]],
	["vcmpfalse_osss", ["", "*=90+92"]],
	["vcmpfalsepd", ["", "*=90+91+92"]],
	["vcmpfalseps", ["", "*=90+91+92"]],
	["vcmpfalsesd", ["", "*=90+92"]],
	["vcmpfalsess", ["", "*=90+92"]],
	["vcmpge_oqpd", ["", "*=90+91+92"]],
	["vcmpge_oqps", ["", "*=90+91+92"]],
	["vcmpge_oqsd", ["", "*=90+92"]],
	["vcmpge_oqss", ["", "*=90+92"]],
	["vcmpge_ospd", ["", "*=90+91+92"]],
	["vcmpge_osps", ["", "*=90+91+92"]],
	["vcmpge_ossd", ["", "*=90+92"]],
	["vcmpge_osss", ["", "*=90+92"]],
	["vcmpgepd", ["", "*=90+91+92"]],
	["vcmpgeps", ["", "*=90+91+92"]],
	["vcmpgesd", ["", "*=90+92"]],
	["vcmpgess", ["", "*=90+92"]],
	["vcmpgt_oqpd", ["", "*=90+91+92"]],
	["vcmpgt_oqps", ["", "*=90+91+92"]],
	["vcmpgt_oqsd", ["", "*=90+92"]],
	["vcmpgt_oqss", ["", "*=90+92"]],
	["vcmpgt_ospd", ["", "*=90+91+92"]],
	["vcmpgt_osps", ["", "*=90+91+92"]],
	["vcmpgt_ossd", ["", "*=90+92"]],
	["vcmpgt_osss", ["", "*=90+92"]],
	["vcmpgtpd", ["", "*=90+91+92"]],
	["vcmpgtps", ["", "*=90+91+92"]],
	["vcmpgtsd", ["", "*=90+92"]],
	["vcmpgtss", ["", "*=90+92"]],
	["vcmple_oqpd", ["", "*=90+91+92"]],
	["vcmple_oqps", ["", "*=90+91+92"]],
	["vcmple_oqsd", ["", "*=90+92"]],
	["vcmple_oqss", ["", "*=90+92"]],
	["vcmple_ospd", ["", "*=90+91+92"]],
	["vcmple_osps", ["", "*=90+91+92"]],
	["vcmple_ossd", ["", "*=90+92"]],
	["vcmple_osss", ["", "*=90+92"]],
	["vcmplepd", ["", "*=90+91+92"]],
	["vcmpleps", ["", "*=90+91+92"]],
	["vcmplesd", ["", "*=90+92"]],
	["vcmpless", ["", "*=90+92"]],
	["vcmplt_oqpd", ["", "*=90+91+92"]],
	["vcmplt_oqps", ["", "*=90+91+92"]],
	["vcmplt_oqsd", ["", "*=90+92"]],
	["vcmplt_oqss", ["", "*=90+92"]],
	["vcmplt_ospd", ["", "*=90+91+92"]],
	["vcmplt_osps", ["", "*=90+91+92"]],
	["vcmplt_ossd", ["", "*=90+92"]],
	["vcmplt_osss", ["", "*=90+92"]],
	["vcmpltpd", ["", "*=90+91+92"]],
	["vcmpltps", ["", "*=90+91+92"]],
	["vcmpltsd", ["", "*=90+92"]],
	["vcmpltss", ["", "*=90+92"]],
	["vcmpneq_oqpd", ["", "*=90+91+92"]],
	["vcmpneq_oqps", ["", "*=90+91+92"]],
	["vcmpneq_oqsd", ["", "*=90+92"]],
	["vcmpneq_oqss", ["", "*=90+92"]],
	["vcmpneq_ospd", ["", "*=90+91+92"]],
	["vcmpneq_osps", ["", "*=90+91+92"]],
	["vcmpneq_ossd", ["", "*=90+92"]],
	["vcmpneq_osss", ["", "*=90+92"]],
	["vcmpneq_uqpd", ["", "*=90+91+92"]],
	["vcmpneq_uqps", ["", "*=90+91+92"]],
	["vcmpneq_uqsd", ["", "*=90+92"]],
	["vcmpneq_uqss", ["", "*=90+92"]],
	["vcmpneq_uspd", ["", "*=90+91+92"]],
	["vcmpneq_usps", ["", "*=90+91+92"]],
	["vcmpneq_ussd", ["", "*=90+92"]],
	["vcmpneq_usss", ["", "*=90+92"]],
	["vcmpneqpd", ["", "*=90+91+92"]],
	["vcmpneqps", ["", "*=90+91+92"]],
	["vcmpneqsd", ["", "*=90+92"]],
	["vcmpneqss", ["", "*=90+92"]],
	["vcmpnge_uqpd", ["", "*=90+91+92"]],
	["vcmpnge_uqps", ["", "*=90+91+92"]],
	["vcmpnge_uqsd", ["", "*=90+92"]],
	["vcmpnge_uqss", ["", "*=90+92"]],
	["vcmpnge_uspd", ["", "*=90+91+92"]],
	["vcmpnge_usps", ["", "*=90+91+92"]],
	["vcmpnge_ussd", ["", "*=90+92"]],
	["vcmpnge_usss", ["", "*=90+92"]],
	["vcmpngepd", ["", "*=90+91+92"]],
	["vcmpngeps", ["", "*=90+91+92"]],
	["vcmpngesd", ["", "*=90+92"]],
	["vcmpngess", ["", "*=90+92"]],
	["vcmpngt_uqpd", ["", "*=90+91+92"]],
	["vcmpngt_uqps", ["", "*=90+91+92"]],
	["vcmpngt_uqsd", ["", "*=90+92"]],
	["vcmpngt_uqss", ["", "*=90+92"]],
	["vcmpngt_uspd", ["", "*=90+91+92"]],
	["vcmpngt_usps", ["", "*=90+91+92"]],
	["vcmpngt_ussd", ["", "*=90+92"]],
	["vcmpngt_usss", ["", "*=90+92"]],
	["vcmpngtpd", ["", "*=90+91+92"]],
	["vcmpngtps", ["", "*=90+91+92"]],
	["vcmpngtsd", ["", "*=90+92"]],
	["vcmpngtss", ["", "*=90+92"]],
	["vcmpnle_uqpd", ["", "*=90+91+92"]],
	["vcmpnle_uqps", ["", "*=90+91+92"]],
	["vcmpnle_uqsd", ["", "*=90+92"]],
	["vcmpnle_uqss", ["", "*=90+92"]],
	["vcmpnle_uspd", ["", "*=90+91+92"]],
	["vcmpnle_usps", ["", "*=90+91+92"]],
	["vcmpnle_ussd", ["", "*=90+92"]],
	["vcmpnle_usss", ["", "*=90+92"]],
	["vcmpnlepd", ["", "*=90+91+92"]],
	["vcmpnleps", ["", "*=90+91+92"]],
	["vcmpnlesd", ["", "*=90+92"]],
	["vcmpnless", ["", "*=90+92"]],
	["vcmpnlt_uqpd", ["", "*=90+91+92"]],
	["vcmpnlt_uqps", ["", "*=90+91+92"]],
	["vcmpnlt_uqsd", ["", "*=90+92"]],
	["vcmpnlt_uqss", ["", "*=90+92"]],
	["vcmpnlt_uspd", ["", "*=90+91+92"]],
	["vcmpnlt_usps", ["", "*=90+91+92"]],
	["vcmpnlt_ussd", ["", "*=90+92"]],
	["vcmpnlt_usss", ["", "*=90+92"]],
	["vcmpnltpd", ["", "*=90+91+92"]],
	["vcmpnltps", ["", "*=90+91+92"]],
	["vcmpnltsd", ["", "*=90+92"]],
	["vcmpnltss", ["", "*=90+92"]],
	["vcmpord_qpd", ["", "*=90+91+92"]],
	["vcmpord_qps", ["", "*=90+91+92"]],
	["vcmpord_qsd", ["", "*=90+92"]],
	["vcmpord_qss", ["", "*=90+92"]],
	["vcmpord_spd", ["", "*=90+91+92"]],
	["vcmpord_sps", ["", "*=90+91+92"]],
	["vcmpord_ssd", ["", "*=90+92"]],
	["vcmpord_sss", ["", "*=90+92"]],
	["vcmpordpd", ["", "*=90+91+92"]],
	["vcmpordps", ["", "*=90+91+92"]],
	["vcmpordsd", ["", "*=90+92"]],
	["vcmpordss", ["", "*=90+92"]],
	["vcmppd", ["", "*=90+91+92"]],
	["vcmpph", ["", "*=93+94"]],
	["vcmpps", ["", "*=90+91+92"]],
	["vcmpsd", ["", "*=90+92"]],
	["vcmpsh", ["", "*=95"]],
	["vcmpss", ["", "*=90+92"]],
	["vcmptrue_uqpd", ["", "*=90+91+92"]],
	["vcmptrue_uqps", ["", "*=90+91+92"]],
	["vcmptrue_uqsd", ["", "*=90+92"]],
	["vcmptrue_uqss", ["", "*=90+92"]],
	["vcmptrue_uspd", ["", "*=90+91+92"]],
	["vcmptrue_usps", ["", "*=90+91+92"]],
	["vcmptrue_ussd", ["", "*=90+92"]],
	["vcmptrue_usss", ["", "*=90+92"]],
	["vcmptruepd", ["", "*=90+91+92"]],
	["vcmptrueps", ["", "*=90+91+92"]],
	["vcmptruesd", ["", "*=90+92"]],
	["vcmptruess", ["", "*=90+92"]],
	["vcmpunord_qpd", ["", "*=90+91+92"]],
	["vcmpunord_qps", ["", "*=90+91+92"]],
	["vcmpunord_qsd", ["", "*=90+92"]],
	["vcmpunord_qss", ["", "*=90+92"]],
	["vcmpunord_spd", ["", "*=90+91+92"]],
	["vcmpunord_sps", ["", "*=90+91+92"]],
	["vcmpunord_ssd", ["", "*=90+92"]],
	["vcmpunord_sss", ["", "*=90+92"]],
	["vcmpunordpd", ["", "*=90+91+92"]],
	["vcmpunordps", ["", "*=90+91+92"]],
	["vcmpunordsd", ["", "*=90+92"]],
	["vcmpunordss", ["", "*=90+92"]],
	["vcomisbf16", ["", "*=89"]],
	["vcomisd", ["", "*=90+92"]],
	["vcomish", ["", "*=95"]],
	["vcomiss", ["", "*=90+92"]],
	["vcompresspd", ["", "*=91+92"]],
	["vcompressps", ["", "*=91+92"]],
	["vcomxsd", ["", "*=89"]],
	["vcomxsh", ["", "*=89"]],
	["vcomxss", ["", "*=89"]],
	["vcvt2ph2bf8", ["", "*=89"]],
	["vcvt2ph2bf8s", ["", "*=89"]],
	["vcvt2ph2hf8", ["", "*=89"]],
	["vcvt2ph2hf8s", ["", "*=89"]],
	["vcvt2ps2phx", ["", "*=89"]],
	["vcvtbf162ibs", ["", "*=89"]],
	["vcvtbf162iubs", ["", "*=89"]],
	["vcvtbiasph2bf8", ["", "*=89"]],
	["vcvtbiasph2bf8s", ["", "*=89"]],
	["vcvtbiasph2hf8", ["", "*=89"]],
	["vcvtbiasph2hf8s", ["", "*=89"]],
	["vcvtdq2pd", ["", "*=90+91+92"]],
	["vcvtdq2ph", ["", "*=95+103"]],
	["vcvtdq2ps", ["", "*=90+91+92"]],
	["vcvthf82ph", ["", "*=89"]],
	["vcvtne2ps2bf16", ["", "*=104"]],
	["vcvtneebf162ps", ["", "*=101"]],
	["vcvtneeph2ps", ["", "*=101"]],
	["vcvtneobf162ps", ["", "*=101"]],
	["vcvtneoph2ps", ["", "*=101"]],
	["vcvtneps2bf16", ["", "*=101+104"]],
	["vcvtpd2dq", ["", "*=90+91+92"]],
	["vcvtpd2ph", ["", "*=95+103"]],
	["vcvtpd2ps", ["", "*=90+91+92"]],
	["vcvtpd2qq", ["", "*=99+100"]],
	["vcvtpd2udq", ["", "*=91+92"]],
	["vcvtpd2uqq", ["", "*=99+100"]],
	["vcvtph2bf8", ["", "*=89"]],
	["vcvtph2bf8s", ["", "*=89"]],
	["vcvtph2dq", ["", "*=95+103"]],
	["vcvtph2hf8", ["", "*=89"]],
	["vcvtph2hf8s", ["", "*=89"]],
	["vcvtph2ibs", ["", "*=89"]],
	["vcvtph2iubs", ["", "*=89"]],
	["vcvtph2pd", ["", "*=95+103"]],
	["vcvtph2ps", ["", "*=90+91+92+105"]],
	["vcvtph2psx", ["", "*=95+103"]],
	["vcvtph2qq", ["", "*=95+103"]],
	["vcvtph2udq", ["", "*=95+103"]],
	["vcvtph2uqq", ["", "*=95+103"]],
	["vcvtph2uw", ["", "*=95+103"]],
	["vcvtph2w", ["", "*=95+103"]],
	["vcvtps2dq", ["", "*=90+91+92"]],
	["vcvtps2ibs", ["", "*=89"]],
	["vcvtps2iubs", ["", "*=89"]],
	["vcvtps2pd", ["", "*=90+91+92"]],
	["vcvtps2ph", ["", "*=90+91+92+95+103+106"]],
	["vcvtps2phx", ["", "*=95+103"]],
	["vcvtps2qq", ["", "*=99+100"]],
	["vcvtps2udq", ["", "*=91+92"]],
	["vcvtps2uqq", ["", "*=99+100"]],
	["vcvtqq2pd", ["", "*=99+100"]],
	["vcvtqq2ph", ["", "*=103"]],
	["vcvtqq2ps", ["", "*=99+100"]],
	["vcvtsd2sh", ["", "*=95"]],
	["vcvtsd2si", ["", "*=90+92"]],
	["vcvtsd2ss", ["", "*=90+92"]],
	["vcvtsd2usi", ["", "*=92"]],
	["vcvtsh2sd", ["", "*=95"]],
	["vcvtsh2si", ["", "*=95"]],
	["vcvtsh2ss", ["", "*=95"]],
	["vcvtsh2usi", ["", "*=95"]],
	["vcvtsi2sd", ["", "*=90+92"]],
	["vcvtsi2sh", ["", "*=95"]],
	["vcvtsi2ss", ["", "*=90+92"]],
	["vcvtss2sd", ["", "*=90+92"]],
	["vcvtss2sh", ["", "*=95"]],
	["vcvtss2si", ["", "*=90+92"]],
	["vcvtss2usi", ["", "*=92"]],
	["vcvttbf162ibs", ["", "*=89"]],
	["vcvttbf162iubs", ["", "*=89"]],
	["vcvttpd2dq", ["", "*=90+91+92"]],
	["vcvttpd2dqs", ["", "*=89"]],
	["vcvttpd2qq", ["", "*=99+100"]],
	["vcvttpd2qqs", ["", "*=89"]],
	["vcvttpd2udq", ["", "*=91+92"]],
	["vcvttpd2udqs", ["", "*=89"]],
	["vcvttpd2uqq", ["", "*=99+100"]],
	["vcvttpd2uqqs", ["", "*=89"]],
	["vcvttph2dq", ["", "*=95+103"]],
	["vcvttph2ibs", ["", "*=89"]],
	["vcvttph2iubs", ["", "*=89"]],
	["vcvttph2qq", ["", "*=95+103"]],
	["vcvttph2udq", ["", "*=95+103"]],
	["vcvttph2uqq", ["", "*=95+103"]],
	["vcvttph2uw", ["", "*=95+103"]],
	["vcvttph2w", ["", "*=95+103"]],
	["vcvttps2dq", ["", "*=90+91+92"]],
	["vcvttps2dqs", ["", "*=89"]],
	["vcvttps2ibs", ["", "*=89"]],
	["vcvttps2iubs", ["", "*=89"]],
	["vcvttps2qq", ["", "*=99+100"]],
	["vcvttps2qqs", ["", "*=89"]],
	["vcvttps2udq", ["", "*=91+92"]],
	["vcvttps2udqs", ["", "*=89"]],
	["vcvttps2uqq", ["", "*=99+100"]],
	["vcvttps2uqqs", ["", "*=89"]],
	["vcvttsd2si", ["", "*=90+92"]],
	["vcvttsd2sis", ["", "*=89"]],
	["vcvttsd2usi", ["", "*=92"]],
	["vcvttsd2usis", ["", "*=89"]],
	["vcvttsh2si", ["", "*=95"]],
	["vcvttsh2usi", ["", "*=95"]],
	["vcvttss2si", ["", "*=90+92"]],
	["vcvttss2sis", ["", "*=89"]],
	["vcvttss2usi", ["", "*=92"]],
	["vcvttss2usis", ["", "*=89"]],
	["vcvtudq2pd", ["", "*=91+92"]],
	["vcvtudq2ph", ["", "*=95+103"]],
	["vcvtudq2ps", ["", "*=91+92"]],
	["vcvtuqq2pd", ["", "*=99+100"]],
	["vcvtuqq2ph", ["", "*=95+103"]],
	["vcvtuqq2ps", ["", "*=99+100"]],
	["vcvtusi2sd", ["", "*=92"]],
	["vcvtusi2sh", ["", "*=95"]],
	["vcvtusi2ss", ["", "*=92+95"]],
	["vcvtuw2ph", ["", "*=95+103"]],
	["vcvtw2ph", ["", "*=95+103"]],
	["vdbpsadbw", ["", "*=107+108"]],
	["vdivbf16", ["", "*=89"]],
	["vdivpd", ["", "*=90+91+92"]],
	["vdivph", ["", "*=95+103"]],
	["vdivps", ["", "*=90+91+92"]],
	["vdivsd", ["", "*=90+92"]],
	["vdivsh", ["", "*=95"]],
	["vdivss", ["", "*=90+92"]],
	["vdpbf16ps", ["", "*=104"]],
	["vdppd", ["", "*=90"]],
	["vdpphps", ["", "*=89"]],
	["vdpps", ["", "*=90"]],
	["vendscaleph", ["", "*=95+103"]],
	["vendscalesh", ["", "*=95"]],
	["verr", ["", "*=18"]],
	["verw", ["", "*=18"]],
	["vexp2pd", ["", "*=109"]],
	["vexp2ps", ["", "*=109"]],
	["vexpandpd", ["", "*=91+92"]],
	["vexpandps", ["", "*=91+92"]],
	["vextractf128", ["", "*=90"]],
	["vextractf32x4", ["", "*=91+92+110+111"]],
	["vextractf32x8", ["", "*=100+112"]],
	["vextractf64x2", ["", "*=99+100+112+113"]],
	["vextractf64x4", ["", "*=92+111"]],
	["vextracti128", ["", "*=102"]],
	["vextracti32x4", ["", "*=91+92+110+111"]],
	["vextracti32x8", ["", "*=100+112"]],
	["vextracti64x2", ["", "*=99+100+112+113"]],
	["vextracti64x4", ["", "*=92+111"]],
	["vextractps", ["", "*=90+92"]],
	["vfcmaddcph", ["", "*=103"]],
	["vfcmaddcsh", ["", "*=95"]],
	["vfcmulcpch", ["", "*=103"]],
	["vfcmulcph", ["", "*=93+94"]],
	["vfcmulcsh", ["", "*=95"]],
	["vfixupimmpd", ["", "*=91+92"]],
	["vfixupimmps", ["", "*=91+92"]],
	["vfixupimmsd", ["", "*=92"]],
	["vfixupimmss", ["", "*=92"]],
	["vfmadd123pd", ["", "*=114"]],
	["vfmadd123ps", ["", "*=114"]],
	["vfmadd123sd", ["", "*=114"]],
	["vfmadd123ss", ["", "*=114"]],
	["vfmadd132bf16", ["", "*=89"]],
	["vfmadd132pd", ["", "*=91+92+114"]],
	["vfmadd132ph", ["", "*=95+103"]],
	["vfmadd132ps", ["", "*=91+92+114"]],
	["vfmadd132sd", ["", "*=92+114"]],
	["vfmadd132sh", ["", "*=94"]],
	["vfmadd132ss", ["", "*=92+114"]],
	["vfmadd213bf16", ["", "*=89"]],
	["vfmadd213pd", ["", "*=91+92+114"]],
	["vfmadd213ph", ["", "*=95+103"]],
	["vfmadd213ps", ["", "*=91+92+114"]],
	["vfmadd213sd", ["", "*=92+114"]],
	["vfmadd213sh", ["", "*=94"]],
	["vfmadd213ss", ["", "*=92+114"]],
	["vfmadd231bf16", ["", "*=89"]],
	["vfmadd231pd", ["", "*=91+92+114"]],
	["vfmadd231ph", ["", "*=95+103"]],
	["vfmadd231ps", ["", "*=91+92+114"]],
	["vfmadd231sd", ["", "*=92+114"]],
	["vfmadd231sh", ["", "*=94"]],
	["vfmadd231ss", ["", "*=92+114"]],
	["vfmadd312pd", ["", "*=114"]],
	["vfmadd312ps", ["", "*=114"]],
	["vfmadd312sd", ["", "*=114"]],
	["vfmadd312ss", ["", "*=114"]],
	["vfmadd321pd", ["", "*=114"]],
	["vfmadd321ps", ["", "*=114"]],
	["vfmadd321sd", ["", "*=114"]],
	["vfmadd321ss", ["", "*=114"]],
	["vfmaddcph", ["", "*=103"]],
	["vfmaddcsh", ["", "*=95"]],
	["vfmaddpd", ["", "*=115"]],
	["vfmaddps", ["", "*=115"]],
	["vfmaddsd", ["", "*=115"]],
	["vfmaddss", ["", "*=115"]],
	["vfmaddsub123pd", ["", "*=114"]],
	["vfmaddsub123ps", ["", "*=114"]],
	["vfmaddsub132pd", ["", "*=91+92+114"]],
	["vfmaddsub132ph", ["", "*=95+103"]],
	["vfmaddsub132ps", ["", "*=91+92+114"]],
	["vfmaddsub213pd", ["", "*=91+92+114"]],
	["vfmaddsub213ph", ["", "*=95+103"]],
	["vfmaddsub213ps", ["", "*=91+92+114"]],
	["vfmaddsub231pd", ["", "*=91+92+114"]],
	["vfmaddsub231ph", ["", "*=95+103"]],
	["vfmaddsub231ps", ["", "*=91+92+114"]],
	["vfmaddsub312pd", ["", "*=114"]],
	["vfmaddsub312ps", ["", "*=114"]],
	["vfmaddsub321pd", ["", "*=114"]],
	["vfmaddsub321ps", ["", "*=114"]],
	["vfmaddsubpd", ["", "*=115"]],
	["vfmaddsubps", ["", "*=115"]],
	["vfmsub123pd", ["", "*=114"]],
	["vfmsub123ps", ["", "*=114"]],
	["vfmsub123sd", ["", "*=114"]],
	["vfmsub123ss", ["", "*=114"]],
	["vfmsub132bf16", ["", "*=89"]],
	["vfmsub132pd", ["", "*=91+92+114"]],
	["vfmsub132ph", ["", "*=95+103"]],
	["vfmsub132ps", ["", "*=91+92+114"]],
	["vfmsub132sd", ["", "*=92+114"]],
	["vfmsub132sh", ["", "*=94"]],
	["vfmsub132ss", ["", "*=92+114"]],
	["vfmsub213bf16", ["", "*=89"]],
	["vfmsub213pd", ["", "*=91+92+114"]],
	["vfmsub213ph", ["", "*=95+103"]],
	["vfmsub213ps", ["", "*=91+92+114"]],
	["vfmsub213sd", ["", "*=92+114"]],
	["vfmsub213sh", ["", "*=94"]],
	["vfmsub213ss", ["", "*=92+114"]],
	["vfmsub231bf16", ["", "*=89"]],
	["vfmsub231pd", ["", "*=91+92+114"]],
	["vfmsub231ph", ["", "*=95+103"]],
	["vfmsub231ps", ["", "*=91+92+114"]],
	["vfmsub231sd", ["", "*=92+114"]],
	["vfmsub231sh", ["", "*=94"]],
	["vfmsub231ss", ["", "*=92+114"]],
	["vfmsub312pd", ["", "*=114"]],
	["vfmsub312ps", ["", "*=114"]],
	["vfmsub312sd", ["", "*=114"]],
	["vfmsub312ss", ["", "*=114"]],
	["vfmsub321pd", ["", "*=114"]],
	["vfmsub321ps", ["", "*=114"]],
	["vfmsub321sd", ["", "*=114"]],
	["vfmsub321ss", ["", "*=114"]],
	["vfmsubadd123pd", ["", "*=114"]],
	["vfmsubadd123ps", ["", "*=114"]],
	["vfmsubadd132pd", ["", "*=91+92+114"]],
	["vfmsubadd132ph", ["", "*=95+103"]],
	["vfmsubadd132ps", ["", "*=91+92+114"]],
	["vfmsubadd213pd", ["", "*=91+92+114"]],
	["vfmsubadd213ph", ["", "*=95+103"]],
	["vfmsubadd213ps", ["", "*=91+92+114"]],
	["vfmsubadd231pd", ["", "*=91+92+114"]],
	["vfmsubadd231ph", ["", "*=95+103"]],
	["vfmsubadd231ps", ["", "*=91+92+114"]],
	["vfmsubadd312pd", ["", "*=114"]],
	["vfmsubadd312ps", ["", "*=114"]],
	["vfmsubadd321pd", ["", "*=114"]],
	["vfmsubadd321ps", ["", "*=114"]],
	["vfmsubaddpd", ["", "*=115"]],
	["vfmsubaddps", ["", "*=115"]],
	["vfmsubpd", ["", "*=115"]],
	["vfmsubps", ["", "*=115"]],
	["vfmsubsd", ["", "*=115"]],
	["vfmsubss", ["", "*=115"]],
	["vfmulcpch", ["", "*=103"]],
	["vfmulcph", ["", "*=93+94"]],
	["vfmulcsh", ["", "*=95"]],
	["vfnmadd123pd", ["", "*=114"]],
	["vfnmadd123ps", ["", "*=114"]],
	["vfnmadd123sd", ["", "*=114"]],
	["vfnmadd123ss", ["", "*=114"]],
	["vfnmadd132bf16", ["", "*=89"]],
	["vfnmadd132pd", ["", "*=91+92+114"]],
	["vfnmadd132ph", ["", "*=95+103"]],
	["vfnmadd132ps", ["", "*=91+92+114"]],
	["vfnmadd132sd", ["", "*=92+114"]],
	["vfnmadd132sh", ["", "*=94"]],
	["vfnmadd132ss", ["", "*=92+114"]],
	["vfnmadd213bf16", ["", "*=89"]],
	["vfnmadd213pd", ["", "*=91+92+114"]],
	["vfnmadd213ph", ["", "*=95+103"]],
	["vfnmadd213ps", ["", "*=91+92+114"]],
	["vfnmadd213sd", ["", "*=92+114"]],
	["vfnmadd213sh", ["", "*=94"]],
	["vfnmadd213ss", ["", "*=92+114"]],
	["vfnmadd231bf16", ["", "*=89"]],
	["vfnmadd231pd", ["", "*=91+92+114"]],
	["vfnmadd231ph", ["", "*=95+103"]],
	["vfnmadd231ps", ["", "*=91+92+114"]],
	["vfnmadd231sd", ["", "*=92+114"]],
	["vfnmadd231sh", ["", "*=94"]],
	["vfnmadd231ss", ["", "*=92+114"]],
	["vfnmadd312pd", ["", "*=114"]],
	["vfnmadd312ps", ["", "*=114"]],
	["vfnmadd312sd", ["", "*=114"]],
	["vfnmadd312ss", ["", "*=114"]],
	["vfnmadd321pd", ["", "*=114"]],
	["vfnmadd321ps", ["", "*=114"]],
	["vfnmadd321sd", ["", "*=114"]],
	["vfnmadd321ss", ["", "*=114"]],
	["vfnmaddpd", ["", "*=115"]],
	["vfnmaddps", ["", "*=115"]],
	["vfnmaddsd", ["", "*=115"]],
	["vfnmaddss", ["", "*=115"]],
	["vfnmsub123pd", ["", "*=114"]],
	["vfnmsub123ps", ["", "*=114"]],
	["vfnmsub123sd", ["", "*=114"]],
	["vfnmsub123ss", ["", "*=114"]],
	["vfnmsub132bf16", ["", "*=89"]],
	["vfnmsub132pd", ["", "*=91+92+114"]],
	["vfnmsub132ph", ["", "*=95+103"]],
	["vfnmsub132ps", ["", "*=91+92+114"]],
	["vfnmsub132sd", ["", "*=92+114"]],
	["vfnmsub132sh", ["", "*=94"]],
	["vfnmsub132ss", ["", "*=92+114"]],
	["vfnmsub213bf16", ["", "*=89"]],
	["vfnmsub213pd", ["", "*=91+92+114"]],
	["vfnmsub213ph", ["", "*=95+103"]],
	["vfnmsub213ps", ["", "*=91+92+114"]],
	["vfnmsub213sd", ["", "*=92+114"]],
	["vfnmsub213sh", ["", "*=94"]],
	["vfnmsub213ss", ["", "*=92+114"]],
	["vfnmsub231bf16", ["", "*=89"]],
	["vfnmsub231pd", ["", "*=91+92+114"]],
	["vfnmsub231ph", ["", "*=95+103"]],
	["vfnmsub231ps", ["", "*=91+92+114"]],
	["vfnmsub231sd", ["", "*=92+114"]],
	["vfnmsub231sh", ["", "*=94"]],
	["vfnmsub231ss", ["", "*=92+114"]],
	["vfnmsub312pd", ["", "*=114"]],
	["vfnmsub312ps", ["", "*=114"]],
	["vfnmsub312sd", ["", "*=114"]],
	["vfnmsub312ss", ["", "*=114"]],
	["vfnmsub321pd", ["", "*=114"]],
	["vfnmsub321ps", ["", "*=114"]],
	["vfnmsub321sd", ["", "*=114"]],
	["vfnmsub321ss", ["", "*=114"]],
	["vfnmsubpd", ["", "*=115"]],
	["vfnmsubps", ["", "*=115"]],
	["vfnmsubsd", ["", "*=115"]],
	["vfnmsubss", ["", "*=115"]],
	["vfpclassbf16", ["", "*=89"]],
	["vfpclasspd", ["", "*=99+100"]],
	["vfpclassph", ["", "*=95+103"]],
	["vfpclassps", ["", "*=99+100"]],
	["vfpclasssd", ["", "*=100"]],
	["vfpclasssh", ["", "*=95"]],
	["vfpclassss", ["", "*=100"]],
	["vfrczpd", ["", "*=116"]],
	["vfrczps", ["", "*=116"]],
	["vfrczsd", ["", "*=116"]],
	["vfrczss", ["", "*=116"]],
	["vgatherdpd", ["", "*=117+118+119"]],
	["vgatherdps", ["", "*=117+118+119"]],
	["vgatherpf0dpd", ["", "*=120"]],
	["vgatherpf0dps", ["", "*=120"]],
	["vgatherpf0qpd", ["", "*=120"]],
	["vgatherpf0qps", ["", "*=120"]],
	["vgatherpf1dpd", ["", "*=120"]],
	["vgatherpf1dps", ["", "*=120"]],
	["vgatherpf1qpd", ["", "*=120"]],
	["vgatherpf1qps", ["", "*=120"]],
	["vgatherqpd", ["", "*=117+118+119"]],
	["vgatherqps", ["", "*=117+118+119"]],
	["vgetexpbf16", ["", "*=89"]],
	["vgetexppd", ["", "*=91+92"]],
	["vgetexpph", ["", "*=95+103"]],
	["vgetexpps", ["", "*=91+92"]],
	["vgetexpsd", ["", "*=92"]],
	["vgetexpsh", ["", "*=95"]],
	["vgetexpss", ["", "*=92"]],
	["vgetmantbf16", ["", "*=89"]],
	["vgetmantpd", ["", "*=91+92"]],
	["vgetmantph", ["", "*=95+103"]],
	["vgetmantps", ["", "*=91+92"]],
	["vgetmantsd", ["", "*=92"]],
	["vgetmantsh", ["", "*=95"]],
	["vgetmantss", ["", "*=92"]],
	["vgetmaxph", ["", "*=95+103"]],
	["vgetmaxsh", ["", "*=95"]],
	["vgetminph", ["", "*=95+103"]],
	["vgetminsh", ["", "*=95"]],
	["vgf2p8affineinvqb", ["", "*=121+122+123"]],
	["vgf2p8affineqb", ["", "*=121+122+123"]],
	["vgf2p8mulb", ["", "*=121+122+123"]],
	["vhaddpd", ["", "*=90"]],
	["vhaddps", ["", "*=90"]],
	["vhsubpd", ["", "*=90"]],
	["vhsubps", ["", "*=90"]],
	["vinsertf128", ["", "*=90"]],
	["vinsertf32x4", ["", "*=91+92"]],
	["vinsertf32x8", ["", "*=100"]],
	["vinsertf64x2", ["", "*=99+100"]],
	["vinsertf64x4", ["", "*=92"]],
	["vinserti128", ["", "*=102"]],
	["vinserti32x4", ["", "*=91+92"]],
	["vinserti32x8", ["", "*=100"]],
	["vinserti64x2", ["", "*=99+100"]],
	["vinserti64x4", ["", "*=92"]],
	["vinsertps", ["", "*=90+92"]],
	["vlddqu", ["", "*=90"]],
	["vldmxcsr", ["", "*=90"]],
	["vldqqu", ["", "*=90"]],
	["vmaskmovdqu", ["", "*=90"]],
	["vmaskmovpd", ["", "*=90"]],
	["vmaskmovps", ["", "*=90"]],
	["vmaxbf16", ["", "*=89"]],
	["vmaxpd", ["", "*=90+91+92"]],
	["vmaxph", ["", "*=95+103"]],
	["vmaxps", ["", "*=90+91+92"]],
	["vmaxsd", ["", "*=90+92"]],
	["vmaxsh", ["", "*=94"]],
	["vmaxss", ["", "*=90+92"]],
	["vmcall", ["", "*=23"]],
	["vmclear", ["", "*=23"]],
	["vmfunc", ["", "*=23"]],
	["vmgexit", ["", "*=23"]],
	["vminbf16", ["", "*=89"]],
	["vminmaxbf16", ["", "*=89"]],
	["vminmaxpd", ["", "*=89"]],
	["vminmaxph", ["", "*=89"]],
	["vminmaxps", ["", "*=89"]],
	["vminmaxsd", ["", "*=89"]],
	["vminmaxsh", ["", "*=89"]],
	["vminmaxss", ["", "*=89"]],
	["vminpd", ["", "*=90+91+92"]],
	["vminph", ["", "*=95+103"]],
	["vminps", ["", "*=90+91+92"]],
	["vminsd", ["", "*=90+92"]],
	["vminsh", ["", "*=94"]],
	["vminss", ["", "*=90+92"]],
	["vmlaunch", ["", "*=23"]],
	["vmload", ["", "*=23"]],
	["vmmcall", ["", "*=23"]],
	["vmovapd", ["", "*=90+91+92"]],
	["vmovaps", ["", "*=90+91+92"]],
	["vmovd", ["", "*=89+90+92"]],
	["vmovddup", ["", "*=90+91+92"]],
	["vmovdqa", ["", "*=90"]],
	["vmovdqa32", ["", "*=91+92"]],
	["vmovdqa64", ["", "*=91+92"]],
	["vmovdqu", ["", "*=90"]],
	["vmovdqu16", ["", "*=107+108"]],
	["vmovdqu32", ["", "*=91+92"]],
	["vmovdqu64", ["", "*=91+92"]],
	["vmovdqu8", ["", "*=107+108"]],
	["vmovhlps", ["", "*=90+92"]],
	["vmovhpd", ["", "*=90+92"]],
	["vmovhps", ["", "*=90+92"]],
	["vmovlhps", ["", "*=90+92"]],
	["vmovlpd", ["", "*=90+92"]],
	["vmovlps", ["", "*=90+92"]],
	["vmovmskpd", ["", "*=90"]],
	["vmovmskps", ["", "*=90"]],
	["vmovntdq", ["", "*=90+91+92"]],
	["vmovntdqa", ["", "*=90+91+92+102"]],
	["vmovntpd", ["", "*=90+91+92"]],
	["vmovntps", ["", "*=90+91+92"]],
	["vmovntqq", ["", "*=90"]],
	["vmovq", ["", "*=90+92"]],
	["vmovqqa", ["", "*=90"]],
	["vmovqqu", ["", "*=90"]],
	["vmovsd", ["", "*=90+92"]],
	["vmovsh", ["", "*=95"]],
	["vmovshdup", ["", "*=90+91+92"]],
	["vmovsldup", ["", "*=90+91+92"]],
	["vmovss", ["", "*=90+92"]],
	["vmovupd", ["", "*=90+91+92"]],
	["vmovups", ["", "*=90+91+92"]],
	["vmovw", ["", "*=89+95"]],
	["vmpsadbw", ["", "*=89+90+102"]],
	["vmptrld", ["", "*=23"]],
	["vmptrst", ["", "*=23"]],
	["vmread", ["", "*=23"]],
	["vmresume", ["", "*=23"]],
	["vmrun", ["", "*=23"]],
	["vmsave", ["", "*=23"]],
	["vmulbf16", ["", "*=89"]],
	["vmulpd", ["", "*=90+91+92"]],
	["vmulph", ["", "*=95+103"]],
	["vmulps", ["", "*=90+91+92"]],
	["vmulsd", ["", "*=90+92"]],
	["vmulsh", ["", "*=95"]],
	["vmulss", ["", "*=90+92"]],
	["vmwrite", ["", "*=23"]],
	["vmxoff", ["", "*=23"]],
	["vmxon", ["", "*=23"]],
	["vorpd", ["", "*=90+99+100"]],
	["vorps", ["", "*=90+99+100"]],
	["vp2intersectd", ["", "*=124+125"]],
	["vp2intersectq", ["", "*=124+125"]],
	["vpabsb", ["", "*=90+102+107+108"]],
	["vpabsd", ["", "*=90+91+92+102"]],
	["vpabsq", ["", "*=91+92"]],
	["vpabsw", ["", "*=90+102+107+108"]],
	["vpackssdw", ["", "*=90+102+107+108"]],
	["vpacksswb", ["", "*=90+102+107+108"]],
	["vpackusdw", ["", "*=90+102+107+108"]],
	["vpackuswb", ["", "*=90+102+107+108"]],
	["vpaddb", ["", "*=90+102+107+108"]],
	["vpaddd", ["", "*=90+91+92+102"]],
	["vpaddq", ["", "*=90+91+92+102"]],
	["vpaddsb", ["", "*=90+102+107+108"]],
	["vpaddsw", ["", "*=90+102+107+108"]],
	["vpaddusb", ["", "*=90+102+107+108"]],
	["vpaddusw", ["", "*=90+102+107+108"]],
	["vpaddw", ["", "*=90+102+107+108"]],
	["vpalignr", ["", "*=90+102+107+108"]],
	["vpand", ["", "*=90+102"]],
	["vpandd", ["", "*=91+92"]],
	["vpandn", ["", "*=90+102"]],
	["vpandnd", ["", "*=91+92"]],
	["vpandnq", ["", "*=91+92"]],
	["vpandq", ["", "*=91+92"]],
	["vpavgb", ["", "*=90+102+107+108"]],
	["vpavgw", ["", "*=90+102+107+108"]],
	["vpblendd", ["", "*=102"]],
	["vpblendmb", ["", "*=107+108"]],
	["vpblendmd", ["", "*=91+92"]],
	["vpblendmq", ["", "*=91+92"]],
	["vpblendmw", ["", "*=107+108"]],
	["vpblendvb", ["", "*=90+102"]],
	["vpblendw", ["", "*=90+102"]],
	["vpbroadcastb", ["", "*=102+107+108"]],
	["vpbroadcastd", ["", "*=91+92+102"]],
	["vpbroadcastmb2q", ["", "*=126+127"]],
	["vpbroadcastmw2d", ["", "*=126+127"]],
	["vpbroadcastq", ["", "*=91+92+102"]],
	["vpbroadcastw", ["", "*=102+107+108"]],
	["vpclmulhqhqdq", ["", "*=90+128+129+130"]],
	["vpclmulhqlqdq", ["", "*=90+128+129+130"]],
	["vpclmullqhqdq", ["", "*=90+128+129+130"]],
	["vpclmullqlqdq", ["", "*=90+128+129+130"]],
	["vpclmulqdq", ["", "*=90+128+129+130"]],
	["vpcmov", ["", "*=116"]],
	["vpcmpb", ["", "*=107+108"]],
	["vpcmpd", ["", "*=91+92"]],
	["vpcmpeqb", ["", "*=90+102+107+108"]],
	["vpcmpeqd", ["", "*=90+91+92+102"]],
	["vpcmpeqq", ["", "*=90+91+92+102"]],
	["vpcmpequb", ["", "*=107+108"]],
	["vpcmpequd", ["", "*=91+92"]],
	["vpcmpequq", ["", "*=91+92"]],
	["vpcmpequw", ["", "*=107+108"]],
	["vpcmpeqw", ["", "*=90+102+107+108"]],
	["vpcmpestri", ["", "*=90"]],
	["vpcmpestrm", ["", "*=90"]],
	["vpcmpgeb", ["", "*=107+108"]],
	["vpcmpged", ["", "*=91+92"]],
	["vpcmpgeq", ["", "*=91+92"]],
	["vpcmpgeub", ["", "*=107+108"]],
	["vpcmpgeud", ["", "*=91+92"]],
	["vpcmpgeuq", ["", "*=91+92"]],
	["vpcmpgeuw", ["", "*=107+108"]],
	["vpcmpgew", ["", "*=107+108"]],
	["vpcmpgtb", ["", "*=90+102+107+108"]],
	["vpcmpgtd", ["", "*=90+91+92+102"]],
	["vpcmpgtq", ["", "*=90+91+92+102"]],
	["vpcmpgtub", ["", "*=107+108"]],
	["vpcmpgtud", ["", "*=91+92"]],
	["vpcmpgtuq", ["", "*=91+92"]],
	["vpcmpgtuw", ["", "*=107+108"]],
	["vpcmpgtw", ["", "*=90+102+107+108"]],
	["vpcmpistri", ["", "*=90"]],
	["vpcmpistrm", ["", "*=90"]],
	["vpcmpleb", ["", "*=107+108"]],
	["vpcmpled", ["", "*=91+92"]],
	["vpcmpleq", ["", "*=91+92"]],
	["vpcmpleub", ["", "*=107+108"]],
	["vpcmpleud", ["", "*=91+92"]],
	["vpcmpleuq", ["", "*=91+92"]],
	["vpcmpleuw", ["", "*=107+108"]],
	["vpcmplew", ["", "*=107+108"]],
	["vpcmpltb", ["", "*=107+108"]],
	["vpcmpltd", ["", "*=91+92"]],
	["vpcmpltq", ["", "*=91+92"]],
	["vpcmpltub", ["", "*=107+108"]],
	["vpcmpltud", ["", "*=91+92"]],
	["vpcmpltuq", ["", "*=91+92"]],
	["vpcmpltuw", ["", "*=107+108"]],
	["vpcmpltw", ["", "*=107+108"]],
	["vpcmpneqb", ["", "*=107+108"]],
	["vpcmpneqd", ["", "*=91+92"]],
	["vpcmpneqq", ["", "*=91+92"]],
	["vpcmpnequb", ["", "*=107+108"]],
	["vpcmpnequd", ["", "*=91+92"]],
	["vpcmpnequq", ["", "*=91+92"]],
	["vpcmpnequw", ["", "*=107+108"]],
	["vpcmpneqw", ["", "*=107+108"]],
	["vpcmpngtb", ["", "*=107+108"]],
	["vpcmpngtd", ["", "*=91+92"]],
	["vpcmpngtq", ["", "*=91+92"]],
	["vpcmpngtub", ["", "*=107+108"]],
	["vpcmpngtud", ["", "*=91+92"]],
	["vpcmpngtuq", ["", "*=91+92"]],
	["vpcmpngtuw", ["", "*=107+108"]],
	["vpcmpngtw", ["", "*=107+108"]],
	["vpcmpnleb", ["", "*=107+108"]],
	["vpcmpnled", ["", "*=91+92"]],
	["vpcmpnleq", ["", "*=91+92"]],
	["vpcmpnleub", ["", "*=107+108"]],
	["vpcmpnleud", ["", "*=91+92"]],
	["vpcmpnleuq", ["", "*=91+92"]],
	["vpcmpnleuw", ["", "*=107+108"]],
	["vpcmpnlew", ["", "*=107+108"]],
	["vpcmpnltb", ["", "*=107+108"]],
	["vpcmpnltd", ["", "*=91+92"]],
	["vpcmpnltq", ["", "*=91+92"]],
	["vpcmpnltub", ["", "*=107+108"]],
	["vpcmpnltud", ["", "*=91+92"]],
	["vpcmpnltuq", ["", "*=91+92"]],
	["vpcmpnltuw", ["", "*=107+108"]],
	["vpcmpnltw", ["", "*=107+108"]],
	["vpcmpq", ["", "*=91+92"]],
	["vpcmpub", ["", "*=107+108"]],
	["vpcmpud", ["", "*=91+92"]],
	["vpcmpuq", ["", "*=91+92"]],
	["vpcmpuw", ["", "*=107+108"]],
	["vpcmpw", ["", "*=107+108"]],
	["vpcomb", ["", "*=116"]],
	["vpcomd", ["", "*=116"]],
	["vpcompressb", ["", "*=131+132"]],
	["vpcompressd", ["", "*=91+92"]],
	["vpcompressq", ["", "*=91+92"]],
	["vpcompressw", ["", "*=131+132"]],
	["vpcomq", ["", "*=116"]],
	["vpcomub", ["", "*=116"]],
	["vpcomud", ["", "*=116"]],
	["vpcomuq", ["", "*=116"]],
	["vpcomuw", ["", "*=116"]],
	["vpcomw", ["", "*=116"]],
	["vpconflictd", ["", "*=126+127"]],
	["vpconflictq", ["", "*=126+127"]],
	["vpdpbssd", ["", "*=133+134"]],
	["vpdpbssds", ["", "*=133+134"]],
	["vpdpbsud", ["", "*=133+134"]],
	["vpdpbsuds", ["", "*=133+134"]],
	["vpdpbusd", ["", "*=135+136"]],
	["vpdpbusds", ["", "*=135+136"]],
	["vpdpbuud", ["", "*=133+134"]],
	["vpdpbuuds", ["", "*=133+134"]],
	["vpdpwssd", ["", "*=135+136"]],
	["vpdpwssds", ["", "*=135+136"]],
	["vpdpwsud", ["", "*=134"]],
	["vpdpwsuds", ["", "*=134"]],
	["vpdpwusd", ["", "*=134"]],
	["vpdpwusds", ["", "*=134"]],
	["vpdpwuud", ["", "*=134"]],
	["vpdpwuuds", ["", "*=134"]],
	["vperm2f128", ["", "*=90"]],
	["vperm2i128", ["", "*=102"]],
	["vpermb", ["", "*=137+138"]],
	["vpermd", ["", "*=91+92+102"]],
	["vpermi2b", ["", "*=137+138"]],
	["vpermi2d", ["", "*=91+92"]],
	["vpermi2pd", ["", "*=91+92"]],
	["vpermi2ps", ["", "*=91+92"]],
	["vpermi2q", ["", "*=91+92"]],
	["vpermi2w", ["", "*=107+108"]],
	["vpermilpd", ["", "*=90+91+92"]],
	["vpermilps", ["", "*=90+91+92"]],
	["vpermpd", ["", "*=91+92+102"]],
	["vpermps", ["", "*=91+92+102"]],
	["vpermq", ["", "*=91+92+102"]],
	["vpermt2b", ["", "*=137+138"]],
	["vpermt2d", ["", "*=91+92"]],
	["vpermt2pd", ["", "*=91+92"]],
	["vpermt2ps", ["", "*=91+92"]],
	["vpermt2q", ["", "*=91+92"]],
	["vpermt2w", ["", "*=107+108"]],
	["vpermw", ["", "*=107+108"]],
	["vpexpandb", ["", "*=131+132"]],
	["vpexpandd", ["", "*=91+92"]],
	["vpexpandq", ["", "*=91+92"]],
	["vpexpandw", ["", "*=131+132"]],
	["vpextrb", ["", "*=90+108"]],
	["vpextrd", ["", "*=90+100"]],
	["vpextrq", ["", "*=90+100"]],
	["vpextrw", ["", "*=90+108"]],
	["vpgatherdd", ["", "*=117+118+119"]],
	["vpgatherdq", ["", "*=117+118+119"]],
	["vpgatherqd", ["", "*=117+118+119"]],
	["vpgatherqq", ["", "*=117+118+119"]],
	["vphaddbd", ["", "*=116"]],
	["vphaddbq", ["", "*=116"]],
	["vphaddbw", ["", "*=116"]],
	["vphaddd", ["", "*=90+102"]],
	["vphadddq", ["", "*=116"]],
	["vphaddsw", ["", "*=90+102"]],
	["vphaddubd", ["", "*=116"]],
	["vphaddubq", ["", "*=116"]],
	["vphaddubw", ["", "*=116"]],
	["vphaddudq", ["", "*=116"]],
	["vphadduwd", ["", "*=116"]],
	["vphadduwq", ["", "*=116"]],
	["vphaddw", ["", "*=90+102"]],
	["vphaddwd", ["", "*=116"]],
	["vphaddwq", ["", "*=116"]],
	["vphminposuw", ["", "*=90"]],
	["vphsubbw", ["", "*=116"]],
	["vphsubd", ["", "*=90+102"]],
	["vphsubdq", ["", "*=116"]],
	["vphsubsw", ["", "*=90+102"]],
	["vphsubw", ["", "*=90+102"]],
	["vphsubwd", ["", "*=116"]],
	["vpinsrb", ["", "*=90+108"]],
	["vpinsrd", ["", "*=90+100"]],
	["vpinsrq", ["", "*=90+100"]],
	["vpinsrw", ["", "*=90+108"]],
	["vplzcntd", ["", "*=126+127"]],
	["vplzcntq", ["", "*=126+127"]],
	["vpmacsdd", ["", "*=116"]],
	["vpmacsdqh", ["", "*=116"]],
	["vpmacsdql", ["", "*=116"]],
	["vpmacssdd", ["", "*=116"]],
	["vpmacssdqh", ["", "*=116"]],
	["vpmacssdql", ["", "*=116"]],
	["vpmacsswd", ["", "*=116"]],
	["vpmacssww", ["", "*=116"]],
	["vpmacswd", ["", "*=116"]],
	["vpmacsww", ["", "*=116"]],
	["vpmadcsswd", ["", "*=116"]],
	["vpmadcswd", ["", "*=116"]],
	["vpmadd132ph", ["", "*=95+103"]],
	["vpmadd132sh", ["", "*=95"]],
	["vpmadd213ph", ["", "*=95+103"]],
	["vpmadd213sh", ["", "*=95"]],
	["vpmadd231ph", ["", "*=95+103"]],
	["vpmadd231sh", ["", "*=95"]],
	["vpmadd52huq", ["", "*=139+140+141"]],
	["vpmadd52luq", ["", "*=139+140+141"]],
	["vpmaddubsw", ["", "*=90+102+107+108"]],
	["vpmaddwd", ["", "*=90+102+107+108"]],
	["vpmaskmovd", ["", "*=102"]],
	["vpmaskmovq", ["", "*=102"]],
	["vpmaxsb", ["", "*=90+102+107+108"]],
	["vpmaxsd", ["", "*=90+91+92+102"]],
	["vpmaxsq", ["", "*=91+92"]],
	["vpmaxsw", ["", "*=90+102+107+108"]],
	["vpmaxub", ["", "*=90+102+107+108"]],
	["vpmaxud", ["", "*=90+91+92+102"]],
	["vpmaxuq", ["", "*=91+92"]],
	["vpmaxuw", ["", "*=90+102+107+108"]],
	["vpminsb", ["", "*=90+102+107+108"]],
	["vpminsd", ["", "*=90+91+92+102"]],
	["vpminsq", ["", "*=91+92"]],
	["vpminsw", ["", "*=90+102+107+108"]],
	["vpminub", ["", "*=90+102+107+108"]],
	["vpminud", ["", "*=90+91+92+102"]],
	["vpminuq", ["", "*=91+92"]],
	["vpminuw", ["", "*=90+102+107+108"]],
	["vpmovb2m", ["", "*=107+108"]],
	["vpmovd2m", ["", "*=99+100"]],
	["vpmovdb", ["", "*=91+92"]],
	["vpmovdw", ["", "*=91+92"]],
	["vpmovm2b", ["", "*=107+108"]],
	["vpmovm2d", ["", "*=99+100"]],
	["vpmovm2q", ["", "*=99+100"]],
	["vpmovm2w", ["", "*=107+108"]],
	["vpmovmskb", ["", "*=90+102"]],
	["vpmovq2m", ["", "*=99+100"]],
	["vpmovqb", ["", "*=91+92"]],
	["vpmovqd", ["", "*=91+92"]],
	["vpmovqw", ["", "*=91+92"]],
	["vpmovsdb", ["", "*=91+92"]],
	["vpmovsdw", ["", "*=91+92"]],
	["vpmovsqb", ["", "*=91+92"]],
	["vpmovsqd", ["", "*=91+92"]],
	["vpmovsqw", ["", "*=91+92"]],
	["vpmovswb", ["", "*=107+108"]],
	["vpmovsxbd", ["", "*=90+91+92+102"]],
	["vpmovsxbq", ["", "*=90+91+92+102"]],
	["vpmovsxbw", ["", "*=90+102+107+108"]],
	["vpmovsxdq", ["", "*=90+91+92+102"]],
	["vpmovsxwd", ["", "*=90+91+92+102"]],
	["vpmovsxwq", ["", "*=90+91+92+102"]],
	["vpmovusdb", ["", "*=91+92"]],
	["vpmovusdw", ["", "*=91+92"]],
	["vpmovusqb", ["", "*=91+92"]],
	["vpmovusqd", ["", "*=91+92"]],
	["vpmovusqw", ["", "*=91+92"]],
	["vpmovuswb", ["", "*=107+108"]],
	["vpmovw2m", ["", "*=107+108"]],
	["vpmovwb", ["", "*=107+108"]],
	["vpmovzxbd", ["", "*=90+91+92+102"]],
	["vpmovzxbq", ["", "*=90+91+92+102"]],
	["vpmovzxbw", ["", "*=90+102+107+108"]],
	["vpmovzxdq", ["", "*=90+91+92+102"]],
	["vpmovzxwd", ["", "*=90+91+92+102"]],
	["vpmovzxwq", ["", "*=90+91+92+102"]],
	["vpmsub132ph", ["", "*=95+103"]],
	["vpmsub132sh", ["", "*=95"]],
	["vpmsub213ph", ["", "*=95+103"]],
	["vpmsub213sh", ["", "*=95"]],
	["vpmsub231ph", ["", "*=95+103"]],
	["vpmsub231sh", ["", "*=95"]],
	["vpmuldq", ["", "*=90+91+92+102"]],
	["vpmulhrsw", ["", "*=90+102+107+108"]],
	["vpmulhuw", ["", "*=90+102+107+108"]],
	["vpmulhw", ["", "*=90+102+107+108"]],
	["vpmulld", ["", "*=90+91+92+102"]],
	["vpmullq", ["", "*=99+100"]],
	["vpmullw", ["", "*=90+102+107+108"]],
	["vpmultishiftqb", ["", "*=137+138"]],
	["vpmuludq", ["", "*=90+91+92+102"]],
	["vpnmadd132sh", ["", "*=95"]],
	["vpnmadd213sh", ["", "*=95"]],
	["vpnmadd231sh", ["", "*=95"]],
	["vpnmsub132sh", ["", "*=95"]],
	["vpnmsub213sh", ["", "*=95"]],
	["vpnmsub231sh", ["", "*=95"]],
	["vpopcntb", ["", "*=142+143"]],
	["vpopcntd", ["", "*=144+145"]],
	["vpopcntq", ["", "*=144+145"]],
	["vpopcntw", ["", "*=142+143"]],
	["vpor", ["", "*=90+102"]],
	["vpord", ["", "*=91+92"]],
	["vporq", ["", "*=91+92"]],
	["vpperm", ["", "*=116"]],
	["vprold", ["", "*=91+92"]],
	["vprolq", ["", "*=91+92"]],
	["vprolvd", ["", "*=91+92"]],
	["vprolvq", ["", "*=91+92"]],
	["vprord", ["", "*=91+92"]],
	["vprorq", ["", "*=91+92"]],
	["vprorvd", ["", "*=91+92"]],
	["vprorvq", ["", "*=91+92"]],
	["vprotb", ["", "*=116"]],
	["vprotd", ["", "*=116"]],
	["vprotq", ["", "*=116"]],
	["vprotw", ["", "*=116"]],
	["vpsadbw", ["", "*=90+102+107+108"]],
	["vpscatterdd", ["", "*=118+119"]],
	["vpscatterdq", ["", "*=118+119"]],
	["vpscatterqd", ["", "*=118+119"]],
	["vpscatterqq", ["", "*=118+119"]],
	["vpshab", ["", "*=116"]],
	["vpshad", ["", "*=116"]],
	["vpshaq", ["", "*=116"]],
	["vpshaw", ["", "*=116"]],
	["vpshlb", ["", "*=116"]],
	["vpshld", ["", "*=116"]],
	["vpshldd", ["", "*=131+132"]],
	["vpshldq", ["", "*=131+132"]],
	["vpshldvd", ["", "*=131+132"]],
	["vpshldvq", ["", "*=131+132"]],
	["vpshldvw", ["", "*=131+132"]],
	["vpshldw", ["", "*=131+132"]],
	["vpshlq", ["", "*=116"]],
	["vpshlw", ["", "*=116"]],
	["vpshrdd", ["", "*=131+132"]],
	["vpshrdq", ["", "*=131+132"]],
	["vpshrdvd", ["", "*=131+132"]],
	["vpshrdvq", ["", "*=131+132"]],
	["vpshrdvw", ["", "*=131+132"]],
	["vpshrdw", ["", "*=131+132"]],
	["vpshufb", ["", "*=90+102+107+108"]],
	["vpshufbitqmb", ["", "*=142+143"]],
	["vpshufd", ["", "*=90+91+92+102"]],
	["vpshufhw", ["", "*=90+102+107+108"]],
	["vpshuflw", ["", "*=90+102+107+108"]],
	["vpsignb", ["", "*=90+102"]],
	["vpsignd", ["", "*=90+102"]],
	["vpsignw", ["", "*=90+102"]],
	["vpslld", ["", "*=90+91+92+102"]],
	["vpslldq", ["", "*=90+102+107+108"]],
	["vpsllq", ["", "*=90+91+92+102"]],
	["vpsllvd", ["", "*=91+92+102"]],
	["vpsllvq", ["", "*=91+92+102"]],
	["vpsllvw", ["", "*=107+108"]],
	["vpsllw", ["", "*=90+102+107+108"]],
	["vpsrad", ["", "*=90+91+92+102"]],
	["vpsraq", ["", "*=91+92"]],
	["vpsravd", ["", "*=91+92+102"]],
	["vpsravq", ["", "*=91+92"]],
	["vpsravw", ["", "*=107+108"]],
	["vpsraw", ["", "*=90+102+107+108"]],
	["vpsrld", ["", "*=90+91+92+102"]],
	["vpsrldq", ["", "*=90+102+107+108"]],
	["vpsrlq", ["", "*=90+91+92+102"]],
	["vpsrlvd", ["", "*=91+92+102"]],
	["vpsrlvq", ["", "*=91+92+102"]],
	["vpsrlvw", ["", "*=107+108"]],
	["vpsrlw", ["", "*=90+102+107+108"]],
	["vpsubb", ["", "*=90+102+107+108"]],
	["vpsubd", ["", "*=90+91+92+102"]],
	["vpsubq", ["", "*=90+91+92+102"]],
	["vpsubsb", ["", "*=90+102+107+108"]],
	["vpsubsw", ["", "*=90+102+107+108"]],
	["vpsubusb", ["", "*=90+102+107+108"]],
	["vpsubusw", ["", "*=90+102+107+108"]],
	["vpsubw", ["", "*=90+102+107+108"]],
	["vpternlogd", ["", "*=91+92"]],
	["vpternlogq", ["", "*=91+92"]],
	["vptest", ["", "*=90"]],
	["vptestmb", ["", "*=107+108"]],
	["vptestmd", ["", "*=91+92"]],
	["vptestmq", ["", "*=91+92"]],
	["vptestmw", ["", "*=107+108"]],
	["vptestnmb", ["", "*=107+108"]],
	["vptestnmd", ["", "*=91+92"]],
	["vptestnmq", ["", "*=91+92"]],
	["vptestnmw", ["", "*=107+108"]],
	["vpunpckhbw", ["", "*=90+102+107+108"]],
	["vpunpckhdq", ["", "*=90+91+92+102"]],
	["vpunpckhqdq", ["", "*=90+91+92+102"]],
	["vpunpckhwd", ["", "*=90+102+107+108"]],
	["vpunpcklbw", ["", "*=90+102+107+108"]],
	["vpunpckldq", ["", "*=90+91+92+102"]],
	["vpunpcklqdq", ["", "*=90+91+92+102"]],
	["vpunpcklwd", ["", "*=90+102+107+108"]],
	["vpxor", ["", "*=90+102"]],
	["vpxord", ["", "*=91+92"]],
	["vpxorq", ["", "*=91+92"]],
	["vrangepd", ["", "*=99+100"]],
	["vrangeps", ["", "*=99+100"]],
	["vrangesd", ["", "*=100"]],
	["vrangess", ["", "*=100"]],
	["vrcp14pd", ["", "*=91+92"]],
	["vrcp14ps", ["", "*=91+92"]],
	["vrcp14sd", ["", "*=92"]],
	["vrcp14ss", ["", "*=92"]],
	["vrcp28pd", ["", "*=109"]],
	["vrcp28ps", ["", "*=109"]],
	["vrcp28sd", ["", "*=109"]],
	["vrcp28ss", ["", "*=109"]],
	["vrcpbf16", ["", "*=89"]],
	["vrcpph", ["", "*=95+103"]],
	["vrcpps", ["", "*=90"]],
	["vrcpsh", ["", "*=95"]],
	["vrcpss", ["", "*=90"]],
	["vreducebf16", ["", "*=89"]],
	["vreducepd", ["", "*=99+100"]],
	["vreduceph", ["", "*=95+103"]],
	["vreduceps", ["", "*=99+100"]],
	["vreducesd", ["", "*=100"]],
	["vreducesh", ["", "*=95"]],
	["vreducess", ["", "*=100"]],
	["vrndscalebf16", ["", "*=89"]],
	["vrndscalepd", ["", "*=91+92"]],
	["vrndscaleph", ["", "*=95+103"]],
	["vrndscaleps", ["", "*=91+92"]],
	["vrndscalesd", ["", "*=92"]],
	["vrndscalesh", ["", "*=95"]],
	["vrndscaless", ["", "*=92"]],
	["vroundpd", ["", "*=90"]],
	["vroundps", ["", "*=90"]],
	["vroundsd", ["", "*=90"]],
	["vroundss", ["", "*=90"]],
	["vrsqrt14pd", ["", "*=91+92"]],
	["vrsqrt14ps", ["", "*=91+92"]],
	["vrsqrt14sd", ["", "*=92"]],
	["vrsqrt14ss", ["", "*=92"]],
	["vrsqrt28pd", ["", "*=109"]],
	["vrsqrt28ps", ["", "*=109"]],
	["vrsqrt28sd", ["", "*=109"]],
	["vrsqrt28ss", ["", "*=109"]],
	["vrsqrtbf16", ["", "*=89"]],
	["vrsqrtph", ["", "*=95+103"]],
	["vrsqrtps", ["", "*=90"]],
	["vrsqrtsh", ["", "*=95"]],
	["vrsqrtss", ["", "*=90"]],
	["vscalefbf16", ["", "*=89"]],
	["vscalefpd", ["", "*=91+92"]],
	["vscalefph", ["", "*=95+103"]],
	["vscalefps", ["", "*=91+92"]],
	["vscalefsd", ["", "*=92"]],
	["vscalefsh", ["", "*=95"]],
	["vscalefss", ["", "*=92"]],
	["vscatterdpd", ["", "*=118+119"]],
	["vscatterdps", ["", "*=118+119"]],
	["vscatterpf0dpd", ["", "*=120"]],
	["vscatterpf0dps", ["", "*=120"]],
	["vscatterpf0qpd", ["", "*=120"]],
	["vscatterpf0qps", ["", "*=120"]],
	["vscatterpf1dpd", ["", "*=120"]],
	["vscatterpf1dps", ["", "*=120"]],
	["vscatterpf1qpd", ["", "*=120"]],
	["vscatterpf1qps", ["", "*=120"]],
	["vscatterqpd", ["", "*=118+119"]],
	["vscatterqps", ["", "*=118+119"]],
	["vsha512msg1", ["", "*=146"]],
	["vsha512msg2", ["", "*=146"]],
	["vsha512rnds2", ["", "*=146"]],
	["vshuff32x4", ["", "*=91+92"]],
	["vshuff64x2", ["", "*=91+92"]],
	["vshufi32x4", ["", "*=91+92"]],
	["vshufi64x2", ["", "*=91+92"]],
	["vshufpd", ["", "*=90+91+92"]],
	["vshufps", ["", "*=90+91+92"]],
	["vsm3msg1", ["", "*=147"]],
	["vsm3msg2", ["", "*=147"]],
	["vsm3rnds2", ["", "*=147"]],
	["vsm4key4", ["", "*=148+149"]],
	["vsm4rnds4", ["", "*=148+149"]],
	["vsqrtbf16", ["", "*=89"]],
	["vsqrtpd", ["", "*=90+91+92"]],
	["vsqrtph", ["", "*=95+103"]],
	["vsqrtps", ["", "*=90+91+92"]],
	["vsqrtsd", ["", "*=90+92"]],
	["vsqrtsh", ["", "*=95"]],
	["vsqrtss", ["", "*=90+92"]],
	["vstmxcsr", ["", "*=90"]],
	["vsubbf16", ["", "*=89"]],
	["vsubpd", ["", "*=90+91+92"]],
	["vsubph", ["", "*=95+103"]],
	["vsubps", ["", "*=90+91+92"]],
	["vsubsd", ["", "*=90+92"]],
	["vsubsh", ["", "*=95"]],
	["vsubss", ["", "*=90+92"]],
	["vtestpd", ["", "*=90"]],
	["vtestps", ["", "*=90"]],
	["vucomisd", ["", "*=90+92"]],
	["vucomish", ["", "*=95"]],
	["vucomiss", ["", "*=90+92"]],
	["vucomxsd", ["", "*=89"]],
	["vucomxsh", ["", "*=89"]],
	["vucomxss", ["", "*=89"]],
	["vunpckhpd", ["", "*=90+91+92"]],
	["vunpckhps", ["", "*=90+91+92"]],
	["vunpcklpd", ["", "*=90+91+92"]],
	["vunpcklps", ["", "*=90+91+92"]],
	["vxorpd", ["", "*=90+99+100"]],
	["vxorps", ["", "*=90+99+100"]],
	["vzeroall", ["", "*=90"]],
	["vzeroupper", ["", "*=90"]],
	["wbinvd", ["", "*=25"]],
	["wbnoinvd", ["", "*=150"]],
	["wrfsbase", ["", "*=18"]],
	["wrgsbase", ["", "*=18"]],
	["wrmsr", ["", "*=25"]],
	["wrmsrlist", ["", "*=72"]],
	["wrmsrns", ["", "*=71+151"]],
	["wrpkru", ["", "*=74"]],
	["wrshr", ["", "*=77"]],
	["wrssd", ["", "*=24+152"]],
	["wrssq", ["", "*=24+152"]],
	["wrussd", ["", "*=24+152"]],
	["wrussq", ["", "*=24+152"]],
	["xabort", ["", "*=153"]],
	["xadd", ["gm,g", ""]],
	["xbegin", ["", "*=153"]],
	["xbts", ["", "*=31"]],
	["xchg", ["g,g|g,gm|gm,g", ""]],
	["xcryptcbc", ["", "*=18"]],
	["xcryptcfb", ["", "*=18"]],
	["xcryptctr", ["", "*=18"]],
	["xcryptecb", ["", "*=18"]],
	["xcryptofb", ["", "*=18"]],
	["xend", ["", "*=153"]],
	["xgetbv", ["", "*=18"]],
	["xlat", ["_", ""]],
	["xlatb", ["_", ""]],
	["xnor", ["", "*=6+7+11"]],
	["xnorb", ["", "*=6"]],
	["xnord", ["", "*=7"]],
	["xnorq", ["", "*=7"]],
	["xnorw", ["", "*=11"]],
	["xor", ["g,i|g,gm|gm,g|gm,i", "-,-=6+7+11|-,-,-=6+7+11|g,g,gm=3|g,gm,g=3|g,gm,i=3"]],
	["xorb", ["", "*=6"]],
	["xord", ["", "*=7"]],
	["xorpd", ["x,xm", ""]],
	["xorps", ["x,xm", ""]],
	["xorq", ["", "*=7"]],
	["xorw", ["", "*=11"]],
	["xresldtrk", ["", "*=154"]],
	["xrstor", ["", "*=18"]],
	["xrstor64", ["", "*=18"]],
	["xrstors", ["", "*=18"]],
	["xrstors64", ["", "*=18"]],
	["xsave", ["", "*=18"]],
	["xsave64", ["", "*=18"]],
	["xsavec", ["", "*=18"]],
	["xsavec64", ["", "*=18"]],
	["xsaveopt", ["", "*=18"]],
	["xsaveopt64", ["", "*=18"]],
	["xsaves", ["", "*=18"]],
	["xsaves64", ["", "*=18"]],
	["xsetbv", ["", "*=25"]],
	["xsha1", ["", "*=18"]],
	["xsha256", ["", "*=18"]],
	["xstore", ["", "*=18"]],
	["xsusldtrk", ["", "*=154"]],
	["xtest", ["", "*=153"]]
]);
//#endregion
//#region src/compiler-output/nasm-reserved.ts
/** Every register name NASM reads (`x86/regs.dat`). */
const NASM_REGISTERS = [
	"ah",
	"al",
	"ax",
	"bh",
	"bl",
	"bnd0",
	"bnd1",
	"bnd2",
	"bnd3",
	"bp",
	"bpl",
	"bx",
	"ch",
	"cl",
	"cr0",
	"cr1",
	"cr10",
	"cr11",
	"cr12",
	"cr13",
	"cr14",
	"cr15",
	"cr16",
	"cr17",
	"cr18",
	"cr19",
	"cr2",
	"cr20",
	"cr21",
	"cr22",
	"cr23",
	"cr24",
	"cr25",
	"cr26",
	"cr27",
	"cr28",
	"cr29",
	"cr3",
	"cr30",
	"cr31",
	"cr4",
	"cr5",
	"cr6",
	"cr7",
	"cr8",
	"cr9",
	"cs",
	"cx",
	"dh",
	"di",
	"dil",
	"dl",
	"dr0",
	"dr1",
	"dr10",
	"dr11",
	"dr12",
	"dr13",
	"dr14",
	"dr15",
	"dr16",
	"dr17",
	"dr18",
	"dr19",
	"dr2",
	"dr20",
	"dr21",
	"dr22",
	"dr23",
	"dr24",
	"dr25",
	"dr26",
	"dr27",
	"dr28",
	"dr29",
	"dr3",
	"dr30",
	"dr31",
	"dr4",
	"dr5",
	"dr6",
	"dr7",
	"dr8",
	"dr9",
	"ds",
	"dx",
	"eax",
	"ebp",
	"ebx",
	"ecx",
	"edi",
	"edx",
	"es",
	"esi",
	"esp",
	"fs",
	"gs",
	"k0",
	"k1",
	"k2",
	"k3",
	"k4",
	"k5",
	"k6",
	"k7",
	"mm0",
	"mm1",
	"mm2",
	"mm3",
	"mm4",
	"mm5",
	"mm6",
	"mm7",
	"r10",
	"r10b",
	"r10d",
	"r10w",
	"r11",
	"r11b",
	"r11d",
	"r11w",
	"r12",
	"r12b",
	"r12d",
	"r12w",
	"r13",
	"r13b",
	"r13d",
	"r13w",
	"r14",
	"r14b",
	"r14d",
	"r14w",
	"r15",
	"r15b",
	"r15d",
	"r15w",
	"r16",
	"r16b",
	"r16d",
	"r16w",
	"r17",
	"r17b",
	"r17d",
	"r17w",
	"r18",
	"r18b",
	"r18d",
	"r18w",
	"r19",
	"r19b",
	"r19d",
	"r19w",
	"r20",
	"r20b",
	"r20d",
	"r20w",
	"r21",
	"r21b",
	"r21d",
	"r21w",
	"r22",
	"r22b",
	"r22d",
	"r22w",
	"r23",
	"r23b",
	"r23d",
	"r23w",
	"r24",
	"r24b",
	"r24d",
	"r24w",
	"r25",
	"r25b",
	"r25d",
	"r25w",
	"r26",
	"r26b",
	"r26d",
	"r26w",
	"r27",
	"r27b",
	"r27d",
	"r27w",
	"r28",
	"r28b",
	"r28d",
	"r28w",
	"r29",
	"r29b",
	"r29d",
	"r29w",
	"r30",
	"r30b",
	"r30d",
	"r30w",
	"r31",
	"r31b",
	"r31d",
	"r31w",
	"r8",
	"r8b",
	"r8d",
	"r8w",
	"r9",
	"r9b",
	"r9d",
	"r9w",
	"rax",
	"rbp",
	"rbx",
	"rcx",
	"rdi",
	"rdx",
	"rsi",
	"rsp",
	"segr6",
	"segr7",
	"si",
	"sil",
	"sp",
	"spl",
	"ss",
	"st0",
	"st1",
	"st2",
	"st3",
	"st4",
	"st5",
	"st6",
	"st7",
	"tmm0",
	"tmm1",
	"tmm2",
	"tmm3",
	"tmm4",
	"tmm5",
	"tmm6",
	"tmm7",
	"tr0",
	"tr1",
	"tr2",
	"tr3",
	"tr4",
	"tr5",
	"tr6",
	"tr7",
	"xmm0",
	"xmm1",
	"xmm10",
	"xmm11",
	"xmm12",
	"xmm13",
	"xmm14",
	"xmm15",
	"xmm16",
	"xmm17",
	"xmm18",
	"xmm19",
	"xmm2",
	"xmm20",
	"xmm21",
	"xmm22",
	"xmm23",
	"xmm24",
	"xmm25",
	"xmm26",
	"xmm27",
	"xmm28",
	"xmm29",
	"xmm3",
	"xmm30",
	"xmm31",
	"xmm4",
	"xmm5",
	"xmm6",
	"xmm7",
	"xmm8",
	"xmm9",
	"ymm0",
	"ymm1",
	"ymm10",
	"ymm11",
	"ymm12",
	"ymm13",
	"ymm14",
	"ymm15",
	"ymm16",
	"ymm17",
	"ymm18",
	"ymm19",
	"ymm2",
	"ymm20",
	"ymm21",
	"ymm22",
	"ymm23",
	"ymm24",
	"ymm25",
	"ymm26",
	"ymm27",
	"ymm28",
	"ymm29",
	"ymm3",
	"ymm30",
	"ymm31",
	"ymm4",
	"ymm5",
	"ymm6",
	"ymm7",
	"ymm8",
	"ymm9",
	"zmm0",
	"zmm1",
	"zmm10",
	"zmm11",
	"zmm12",
	"zmm13",
	"zmm14",
	"zmm15",
	"zmm16",
	"zmm17",
	"zmm18",
	"zmm19",
	"zmm2",
	"zmm20",
	"zmm21",
	"zmm22",
	"zmm23",
	"zmm24",
	"zmm25",
	"zmm26",
	"zmm27",
	"zmm28",
	"zmm29",
	"zmm3",
	"zmm30",
	"zmm31",
	"zmm4",
	"zmm5",
	"zmm6",
	"zmm7",
	"zmm8",
	"zmm9"
];
/** Every mnemonic, register, keyword, directive and standard macro name. */
const NASM_RESERVED_NAMES = [
	"?",
	"__?bfloat16?__",
	"__?float128h?__",
	"__?float128l?__",
	"__?float16?__",
	"__?float32?__",
	"__?float64?__",
	"__?float80e?__",
	"__?float80m?__",
	"__?float8?__",
	"__?float?__",
	"__?float_daz?__",
	"__?float_round?__",
	"__?ilog2c?__",
	"__?ilog2e?__",
	"__?ilog2f?__",
	"__?ilog2w?__",
	"__?infinity?__",
	"__?masm_flat?__",
	"__?masm_ptr?__",
	"__?nan?__",
	"__?nasm_has_ifdirective?__",
	"__?qnan?__",
	"__?sect?__",
	"__?sectalign_align_updates_section?__",
	"__?snan?__",
	"__?utf16?__",
	"__?utf16be?__",
	"__?utf16le?__",
	"__?utf32?__",
	"__?utf32be?__",
	"__?utf32le?__",
	"__bits__",
	"__date__",
	"__date_num__",
	"__debug_format__",
	"__file__",
	"__float128h__",
	"__float128l__",
	"__float16__",
	"__float32__",
	"__float64__",
	"__float80e__",
	"__float80m__",
	"__float8__",
	"__float__",
	"__float_daz__",
	"__float_round__",
	"__ilog2c__",
	"__ilog2e__",
	"__ilog2f__",
	"__ilog2w__",
	"__infinity__",
	"__line__",
	"__nan__",
	"__nasm_major__",
	"__nasm_minor__",
	"__nasm_patchlevel__",
	"__nasm_snapshot__",
	"__nasm_subminor__",
	"__nasm_ver__",
	"__nasm_version_id__",
	"__output_format__",
	"__pass__",
	"__posix_time__",
	"__ptr__",
	"__qnan__",
	"__sect__",
	"__sectalign_align_updates_section__",
	"__snan__",
	"__time__",
	"__time_num__",
	"__utc_date__",
	"__utc_date_num__",
	"__utc_time__",
	"__utc_time_num__",
	"__utf16__",
	"__utf16be__",
	"__utf16le__",
	"__utf32__",
	"__utf32be__",
	"__utf32le__",
	"a16",
	"a32",
	"a64",
	"aaa",
	"aad",
	"aadd",
	"aam",
	"aand",
	"aas",
	"abs",
	"absolute",
	"adc",
	"adcx",
	"add",
	"addb",
	"addd",
	"addpd",
	"addps",
	"addq",
	"addsd",
	"addss",
	"addsubpd",
	"addsubps",
	"addw",
	"adox",
	"aesdec",
	"aesdec128kl",
	"aesdec256kl",
	"aesdeclast",
	"aesdecwide128kl",
	"aesdecwide256kl",
	"aesenc",
	"aesenc128kl",
	"aesenc256kl",
	"aesenclast",
	"aesencwide128kl",
	"aesencwide256kl",
	"aesimc",
	"aeskeygenassist",
	"ah",
	"al",
	"align",
	"alignb",
	"and",
	"andb",
	"andd",
	"andn",
	"andnb",
	"andnd",
	"andnpd",
	"andnps",
	"andnq",
	"andnw",
	"andpd",
	"andps",
	"andq",
	"andw",
	"aor",
	"arpl",
	"asp",
	"at",
	"ax",
	"axor",
	"bb0_reset",
	"bb1_reset",
	"bextr",
	"bh",
	"bits",
	"bl",
	"blcfill",
	"blci",
	"blcic",
	"blcmsk",
	"blcs",
	"blendpd",
	"blendps",
	"blendvpd",
	"blendvps",
	"blsfill",
	"blsi",
	"blsic",
	"blsmsk",
	"blsr",
	"bnd",
	"bnd0",
	"bnd1",
	"bnd2",
	"bnd3",
	"bndcl",
	"bndcn",
	"bndcu",
	"bndldx",
	"bndmk",
	"bndmov",
	"bndstx",
	"bound",
	"bp",
	"bpl",
	"brkpt",
	"bsf",
	"bsr",
	"bswap",
	"bt",
	"btc",
	"btr",
	"bts",
	"bx",
	"byte",
	"bzhi",
	"call",
	"cbw",
	"ccmp",
	"ccmpa",
	"ccmpae",
	"ccmpb",
	"ccmpbe",
	"ccmpc",
	"ccmpe",
	"ccmpf",
	"ccmpg",
	"ccmpge",
	"ccmpl",
	"ccmple",
	"ccmpna",
	"ccmpnae",
	"ccmpnb",
	"ccmpnbe",
	"ccmpnc",
	"ccmpne",
	"ccmpng",
	"ccmpnge",
	"ccmpnl",
	"ccmpnle",
	"ccmpno",
	"ccmpns",
	"ccmpnz",
	"ccmpo",
	"ccmps",
	"ccmpt",
	"ccmpz",
	"cdq",
	"cdqe",
	"cfcmova",
	"cfcmovae",
	"cfcmovb",
	"cfcmovbe",
	"cfcmovc",
	"cfcmove",
	"cfcmovg",
	"cfcmovge",
	"cfcmovl",
	"cfcmovle",
	"cfcmovna",
	"cfcmovnae",
	"cfcmovnb",
	"cfcmovnbe",
	"cfcmovnc",
	"cfcmovne",
	"cfcmovng",
	"cfcmovnge",
	"cfcmovnl",
	"cfcmovnle",
	"cfcmovno",
	"cfcmovnp",
	"cfcmovns",
	"cfcmovnz",
	"cfcmovo",
	"cfcmovp",
	"cfcmovpe",
	"cfcmovpo",
	"cfcmovs",
	"cfcmovz",
	"ch",
	"cl",
	"clac",
	"clc",
	"cld",
	"cldemote",
	"clflush",
	"clflushopt",
	"clgi",
	"cli",
	"clrssbsy",
	"clts",
	"clui",
	"clwb",
	"clzero",
	"cmc",
	"cmova",
	"cmovae",
	"cmovb",
	"cmovbe",
	"cmovc",
	"cmove",
	"cmovg",
	"cmovge",
	"cmovl",
	"cmovle",
	"cmovna",
	"cmovnae",
	"cmovnb",
	"cmovnbe",
	"cmovnc",
	"cmovne",
	"cmovng",
	"cmovnge",
	"cmovnl",
	"cmovnle",
	"cmovno",
	"cmovnp",
	"cmovns",
	"cmovnz",
	"cmovo",
	"cmovp",
	"cmovpe",
	"cmovpo",
	"cmovs",
	"cmovz",
	"cmp",
	"cmpaexadd",
	"cmpaxadd",
	"cmpbexadd",
	"cmpbxadd",
	"cmpcxadd",
	"cmpeqpd",
	"cmpeqps",
	"cmpeqsd",
	"cmpeqss",
	"cmpexadd",
	"cmpgexadd",
	"cmpgxadd",
	"cmplepd",
	"cmpleps",
	"cmplesd",
	"cmpless",
	"cmplexadd",
	"cmpltpd",
	"cmpltps",
	"cmpltsd",
	"cmpltss",
	"cmplxadd",
	"cmpnaexadd",
	"cmpnaxadd",
	"cmpnbexadd",
	"cmpnbxadd",
	"cmpncxadd",
	"cmpneqpd",
	"cmpneqps",
	"cmpneqsd",
	"cmpneqss",
	"cmpnexadd",
	"cmpngexadd",
	"cmpngxadd",
	"cmpnlepd",
	"cmpnleps",
	"cmpnlesd",
	"cmpnless",
	"cmpnlexadd",
	"cmpnltpd",
	"cmpnltps",
	"cmpnltsd",
	"cmpnltss",
	"cmpnlxadd",
	"cmpnoxadd",
	"cmpnpxadd",
	"cmpnsxadd",
	"cmpnzxadd",
	"cmpordpd",
	"cmpordps",
	"cmpordsd",
	"cmpordss",
	"cmpoxadd",
	"cmppd",
	"cmppexadd",
	"cmppoxadd",
	"cmpps",
	"cmppxadd",
	"cmpsb",
	"cmpsd",
	"cmpsq",
	"cmpss",
	"cmpsw",
	"cmpsxadd",
	"cmpunordpd",
	"cmpunordps",
	"cmpunordsd",
	"cmpunordss",
	"cmpxchg",
	"cmpxchg16b",
	"cmpxchg486",
	"cmpxchg8b",
	"cmpzxadd",
	"comisd",
	"comiss",
	"common",
	"cpu",
	"cpu_read",
	"cpu_write",
	"cpuid",
	"cqo",
	"cr0",
	"cr1",
	"cr10",
	"cr11",
	"cr12",
	"cr13",
	"cr14",
	"cr15",
	"cr16",
	"cr17",
	"cr18",
	"cr19",
	"cr2",
	"cr20",
	"cr21",
	"cr22",
	"cr23",
	"cr24",
	"cr25",
	"cr26",
	"cr27",
	"cr28",
	"cr29",
	"cr3",
	"cr30",
	"cr31",
	"cr4",
	"cr5",
	"cr6",
	"cr7",
	"cr8",
	"cr9",
	"crc32",
	"cs",
	"ctest",
	"ctesta",
	"ctestae",
	"ctestb",
	"ctestbe",
	"ctestc",
	"cteste",
	"ctestf",
	"ctestg",
	"ctestge",
	"ctestl",
	"ctestle",
	"ctestna",
	"ctestnae",
	"ctestnb",
	"ctestnbe",
	"ctestnc",
	"ctestne",
	"ctestng",
	"ctestnge",
	"ctestnl",
	"ctestnle",
	"ctestno",
	"ctestns",
	"ctestnz",
	"ctesto",
	"ctests",
	"ctestt",
	"ctestz",
	"cvtdq2pd",
	"cvtdq2ps",
	"cvtpd2dq",
	"cvtpd2pi",
	"cvtpd2ps",
	"cvtpi2pd",
	"cvtpi2ps",
	"cvtps2dq",
	"cvtps2pd",
	"cvtps2pi",
	"cvtsd2si",
	"cvtsd2ss",
	"cvtsi2sd",
	"cvtsi2ss",
	"cvtss2sd",
	"cvtss2si",
	"cvttpd2dq",
	"cvttpd2pi",
	"cvttps2dq",
	"cvttps2pi",
	"cvttsd2si",
	"cvttss2si",
	"cwd",
	"cwde",
	"cx",
	"daa",
	"das",
	"db",
	"dd",
	"debug",
	"dec",
	"default",
	"dh",
	"di",
	"dil",
	"div",
	"divpd",
	"divps",
	"divsd",
	"divss",
	"dl",
	"dmint",
	"do",
	"dollarhex",
	"dppd",
	"dpps",
	"dq",
	"dr0",
	"dr1",
	"dr10",
	"dr11",
	"dr12",
	"dr13",
	"dr14",
	"dr15",
	"dr16",
	"dr17",
	"dr18",
	"dr19",
	"dr2",
	"dr20",
	"dr21",
	"dr22",
	"dr23",
	"dr24",
	"dr25",
	"dr26",
	"dr27",
	"dr28",
	"dr29",
	"dr3",
	"dr30",
	"dr31",
	"dr4",
	"dr5",
	"dr6",
	"dr7",
	"dr8",
	"dr9",
	"ds",
	"dt",
	"dup",
	"dw",
	"dword",
	"dx",
	"dy",
	"dz",
	"eax",
	"ebp",
	"ebx",
	"ecx",
	"edi",
	"edx",
	"emms",
	"encls",
	"enclu",
	"enclv",
	"encodekey128",
	"encodekey256",
	"end",
	"endbr32",
	"endbr64",
	"endstruc",
	"enqcmd",
	"enqcmds",
	"enter",
	"enterd",
	"enterq",
	"enterw",
	"equ",
	"erets",
	"eretu",
	"es",
	"esi",
	"esp",
	"export",
	"extern",
	"extractps",
	"extrq",
	"f2xm1",
	"fabs",
	"fadd",
	"faddp",
	"far",
	"fbld",
	"fbstp",
	"fchs",
	"fclex",
	"fcmovb",
	"fcmovbe",
	"fcmove",
	"fcmovnb",
	"fcmovnbe",
	"fcmovne",
	"fcmovnu",
	"fcmovu",
	"fcom",
	"fcomi",
	"fcomip",
	"fcomp",
	"fcompp",
	"fcos",
	"fdecstp",
	"fdisi",
	"fdiv",
	"fdivp",
	"fdivr",
	"fdivrp",
	"femms",
	"feni",
	"ffree",
	"ffreep",
	"fiadd",
	"ficom",
	"ficomp",
	"fidiv",
	"fidivr",
	"fild",
	"fimul",
	"fincstp",
	"finit",
	"fist",
	"fistp",
	"fisttp",
	"fisub",
	"fisubr",
	"fld",
	"fld1",
	"fldcw",
	"fldenv",
	"fldl2e",
	"fldl2t",
	"fldlg2",
	"fldln2",
	"fldpi",
	"fldz",
	"float",
	"fmul",
	"fmulp",
	"fnclex",
	"fndisi",
	"fneni",
	"fninit",
	"fnop",
	"fnsave",
	"fnstcw",
	"fnstenv",
	"fnstsw",
	"fpatan",
	"fprem",
	"fprem1",
	"fptan",
	"frndint",
	"frstor",
	"fs",
	"fsave",
	"fscale",
	"fsetpm",
	"fsin",
	"fsincos",
	"fsqrt",
	"fst",
	"fstcw",
	"fstenv",
	"fstp",
	"fstsw",
	"fsub",
	"fsubp",
	"fsubr",
	"fsubrp",
	"ftst",
	"fucom",
	"fucomi",
	"fucomip",
	"fucomp",
	"fucompp",
	"fwait",
	"fxam",
	"fxch",
	"fxrstor",
	"fxrstor64",
	"fxsave",
	"fxsave64",
	"fxtract",
	"fyl2x",
	"fyl2xp1",
	"getsec",
	"gf2p8affineinvqb",
	"gf2p8affineqb",
	"gf2p8mulb",
	"global",
	"group",
	"gs",
	"haddpd",
	"haddps",
	"hint_nop",
	"hint_nop0",
	"hint_nop1",
	"hint_nop10",
	"hint_nop11",
	"hint_nop12",
	"hint_nop13",
	"hint_nop14",
	"hint_nop15",
	"hint_nop16",
	"hint_nop17",
	"hint_nop18",
	"hint_nop19",
	"hint_nop2",
	"hint_nop20",
	"hint_nop21",
	"hint_nop22",
	"hint_nop23",
	"hint_nop24",
	"hint_nop25",
	"hint_nop26",
	"hint_nop27",
	"hint_nop28",
	"hint_nop29",
	"hint_nop3",
	"hint_nop30",
	"hint_nop31",
	"hint_nop32",
	"hint_nop33",
	"hint_nop34",
	"hint_nop35",
	"hint_nop36",
	"hint_nop37",
	"hint_nop38",
	"hint_nop39",
	"hint_nop4",
	"hint_nop40",
	"hint_nop41",
	"hint_nop42",
	"hint_nop43",
	"hint_nop44",
	"hint_nop45",
	"hint_nop46",
	"hint_nop47",
	"hint_nop48",
	"hint_nop49",
	"hint_nop5",
	"hint_nop50",
	"hint_nop51",
	"hint_nop52",
	"hint_nop53",
	"hint_nop54",
	"hint_nop55",
	"hint_nop56",
	"hint_nop57",
	"hint_nop58",
	"hint_nop59",
	"hint_nop6",
	"hint_nop60",
	"hint_nop61",
	"hint_nop62",
	"hint_nop63",
	"hint_nop7",
	"hint_nop8",
	"hint_nop9",
	"hlt",
	"hreset",
	"hsubpd",
	"hsubps",
	"ibts",
	"icebp",
	"ideal",
	"idiv",
	"iend",
	"import",
	"imul",
	"in",
	"inc",
	"incbin",
	"incsspd",
	"incsspq",
	"insb",
	"insd",
	"insertps",
	"insertq",
	"insw",
	"int",
	"int01",
	"int03",
	"int1",
	"int3",
	"into",
	"invd",
	"invept",
	"invlpg",
	"invlpga",
	"invpcid",
	"invvpid",
	"iret",
	"iretd",
	"iretq",
	"iretw",
	"istruc",
	"ja",
	"jae",
	"jb",
	"jbe",
	"jc",
	"jcxz",
	"je",
	"jecxz",
	"jg",
	"jge",
	"jl",
	"jle",
	"jmp",
	"jmpabs",
	"jmpe",
	"jna",
	"jnae",
	"jnb",
	"jnbe",
	"jnc",
	"jne",
	"jng",
	"jnge",
	"jnl",
	"jnle",
	"jno",
	"jnp",
	"jns",
	"jnz",
	"jo",
	"jp",
	"jpe",
	"jpo",
	"jrcxz",
	"js",
	"jumps",
	"jz",
	"k0",
	"k1",
	"k2",
	"k3",
	"k4",
	"k5",
	"k6",
	"k7",
	"kadd",
	"kaddb",
	"kaddd",
	"kaddq",
	"kaddw",
	"kand",
	"kandb",
	"kandd",
	"kandn",
	"kandnb",
	"kandnd",
	"kandnq",
	"kandnw",
	"kandq",
	"kandw",
	"kmov",
	"kmovb",
	"kmovd",
	"kmovq",
	"kmovw",
	"knot",
	"knotb",
	"knotd",
	"knotq",
	"knotw",
	"kor",
	"korb",
	"kord",
	"korq",
	"kortest",
	"kortestb",
	"kortestd",
	"kortestq",
	"kortestw",
	"korw",
	"kshiftl",
	"kshiftlb",
	"kshiftld",
	"kshiftlq",
	"kshiftlw",
	"kshiftr",
	"kshiftrb",
	"kshiftrd",
	"kshiftrq",
	"kshiftrw",
	"kshl",
	"kshlb",
	"kshld",
	"kshlq",
	"kshlw",
	"kshr",
	"kshrb",
	"kshrd",
	"kshrq",
	"kshrw",
	"ktest",
	"ktestb",
	"ktestd",
	"ktestq",
	"ktestw",
	"kunpck",
	"kunpckbw",
	"kunpckd",
	"kunpckdq",
	"kunpckq",
	"kunpckw",
	"kunpckwd",
	"kxnor",
	"kxnorb",
	"kxnord",
	"kxnorq",
	"kxnorw",
	"kxor",
	"kxorb",
	"kxord",
	"kxorq",
	"kxorw",
	"lahf",
	"lar",
	"lddqu",
	"ldmxcsr",
	"lds",
	"ldtilecfg",
	"lea",
	"leave",
	"leaved",
	"leaveq",
	"leavew",
	"les",
	"lfence",
	"lfs",
	"lgdt",
	"lgs",
	"library",
	"lidt",
	"list",
	"lkgs",
	"lldt",
	"llwpcb",
	"lmsw",
	"loadall",
	"loadall286",
	"loadiwkey",
	"lock",
	"lodsb",
	"lodsd",
	"lodsq",
	"lodsw",
	"long",
	"loop",
	"loopd",
	"loope",
	"looped",
	"loopeq",
	"loopew",
	"loopne",
	"loopned",
	"loopneq",
	"loopnew",
	"loopnz",
	"loopnzd",
	"loopnzq",
	"loopnzw",
	"loopq",
	"loopw",
	"loopz",
	"loopzd",
	"loopzq",
	"loopzw",
	"lsl",
	"lss",
	"ltr",
	"lwpins",
	"lwpval",
	"lzcnt",
	"map",
	"maskmovdqu",
	"maskmovq",
	"maxpd",
	"maxps",
	"maxsd",
	"maxss",
	"mfence",
	"minpd",
	"minps",
	"minsd",
	"minss",
	"mm0",
	"mm1",
	"mm2",
	"mm3",
	"mm4",
	"mm5",
	"mm6",
	"mm7",
	"module",
	"monitor",
	"monitord",
	"monitorq",
	"monitorw",
	"monitorx",
	"montmul",
	"mov",
	"movabs",
	"movapd",
	"movaps",
	"movb",
	"movbe",
	"movd",
	"movddup",
	"movdir64b",
	"movdiri",
	"movdq2q",
	"movdqa",
	"movdqu",
	"movhlps",
	"movhpd",
	"movhps",
	"movlhps",
	"movlpd",
	"movlps",
	"movmskpd",
	"movmskps",
	"movntdq",
	"movntdqa",
	"movnti",
	"movntpd",
	"movntps",
	"movntq",
	"movntsd",
	"movntss",
	"movq",
	"movq2dq",
	"movrs",
	"movsb",
	"movsd",
	"movshdup",
	"movsldup",
	"movsq",
	"movss",
	"movsw",
	"movsx",
	"movsxb",
	"movsxd",
	"movsxw",
	"movupd",
	"movups",
	"movw",
	"movzx",
	"movzxb",
	"movzxd",
	"movzxw",
	"mpsadbw",
	"mul",
	"mulpd",
	"mulps",
	"mulsd",
	"mulss",
	"mulx",
	"mwait",
	"mwaitx",
	"near",
	"neg",
	"nobnd",
	"nop",
	"nop2",
	"nosplit",
	"not",
	"notb",
	"notd",
	"notq",
	"notw",
	"o16",
	"o32",
	"o64",
	"or",
	"orb",
	"ord",
	"org",
	"orpd",
	"orps",
	"orq",
	"ortest",
	"ortestb",
	"ortestd",
	"ortestq",
	"ortestw",
	"orw",
	"osabi",
	"osp",
	"out",
	"outsb",
	"outsd",
	"outsw",
	"oword",
	"p386",
	"p486",
	"p586",
	"pabsb",
	"pabsd",
	"pabsw",
	"packssdw",
	"packsswb",
	"packusdw",
	"packuswb",
	"paddb",
	"paddd",
	"paddq",
	"paddsb",
	"paddsiw",
	"paddsw",
	"paddusb",
	"paddusw",
	"paddw",
	"palignr",
	"pand",
	"pandn",
	"pause",
	"paveb",
	"pavgb",
	"pavgusb",
	"pavgw",
	"pblendvb",
	"pblendw",
	"pbndkb",
	"pclmulhqhqdq",
	"pclmulhqlqdq",
	"pclmullqhqdq",
	"pclmullqlqdq",
	"pclmulqdq",
	"pcmpeqb",
	"pcmpeqd",
	"pcmpeqq",
	"pcmpeqw",
	"pcmpestri",
	"pcmpestrm",
	"pcmpgtb",
	"pcmpgtd",
	"pcmpgtq",
	"pcmpgtw",
	"pcmpistri",
	"pcmpistrm",
	"pcommit",
	"pconfig",
	"pdep",
	"pdistib",
	"pext",
	"pextrb",
	"pextrd",
	"pextrq",
	"pextrw",
	"pf2id",
	"pf2iw",
	"pfacc",
	"pfadd",
	"pfcmpeq",
	"pfcmpge",
	"pfcmpgt",
	"pfmax",
	"pfmin",
	"pfmul",
	"pfnacc",
	"pfpnacc",
	"pfrcp",
	"pfrcpit1",
	"pfrcpit2",
	"pfrcpv",
	"pfrsqit1",
	"pfrsqrt",
	"pfrsqrtv",
	"pfsub",
	"pfsubr",
	"phaddd",
	"phaddsw",
	"phaddw",
	"phminposuw",
	"phsubd",
	"phsubsw",
	"phsubw",
	"pi2fd",
	"pi2fw",
	"pinsrb",
	"pinsrd",
	"pinsrq",
	"pinsrw",
	"pmachriw",
	"pmaddubsw",
	"pmaddwd",
	"pmagw",
	"pmaxsb",
	"pmaxsd",
	"pmaxsw",
	"pmaxub",
	"pmaxud",
	"pmaxuw",
	"pminsb",
	"pminsd",
	"pminsw",
	"pminub",
	"pminud",
	"pminuw",
	"pmovmskb",
	"pmovsxbd",
	"pmovsxbq",
	"pmovsxbw",
	"pmovsxdq",
	"pmovsxwd",
	"pmovsxwq",
	"pmovzxbd",
	"pmovzxbq",
	"pmovzxbw",
	"pmovzxdq",
	"pmovzxwd",
	"pmovzxwq",
	"pmuldq",
	"pmulhriw",
	"pmulhrsw",
	"pmulhrwa",
	"pmulhrwc",
	"pmulhuw",
	"pmulhw",
	"pmulld",
	"pmullw",
	"pmuludq",
	"pmvgezb",
	"pmvlzb",
	"pmvnzb",
	"pmvzb",
	"pop",
	"pop2",
	"pop2p",
	"popa",
	"popad",
	"popaw",
	"popcnt",
	"popf",
	"popfd",
	"popfq",
	"popfw",
	"popp",
	"por",
	"pragma",
	"prefetch",
	"prefetchit0",
	"prefetchit1",
	"prefetchnta",
	"prefetchrst2",
	"prefetcht0",
	"prefetcht1",
	"prefetcht2",
	"prefetchw",
	"prefetchwt1",
	"psadbw",
	"pshufb",
	"pshufd",
	"pshufhw",
	"pshuflw",
	"pshufw",
	"psignb",
	"psignd",
	"psignw",
	"pslld",
	"pslldq",
	"psllq",
	"psllw",
	"psrad",
	"psraw",
	"psrld",
	"psrldq",
	"psrlq",
	"psrlw",
	"psubb",
	"psubd",
	"psubq",
	"psubsb",
	"psubsiw",
	"psubsw",
	"psubusb",
	"psubusw",
	"psubw",
	"pswapd",
	"ptest",
	"ptr",
	"ptwrite",
	"punpckhbw",
	"punpckhdq",
	"punpckhqdq",
	"punpckhwd",
	"punpcklbw",
	"punpckldq",
	"punpcklqdq",
	"punpcklwd",
	"push",
	"push2",
	"push2p",
	"pusha",
	"pushad",
	"pushaw",
	"pushf",
	"pushfd",
	"pushfq",
	"pushfw",
	"pushp",
	"pvalidate",
	"pxor",
	"qword",
	"r10",
	"r10b",
	"r10d",
	"r10w",
	"r11",
	"r11b",
	"r11d",
	"r11w",
	"r12",
	"r12b",
	"r12d",
	"r12w",
	"r13",
	"r13b",
	"r13d",
	"r13w",
	"r14",
	"r14b",
	"r14d",
	"r14w",
	"r15",
	"r15b",
	"r15d",
	"r15w",
	"r16",
	"r16b",
	"r16d",
	"r16w",
	"r17",
	"r17b",
	"r17d",
	"r17w",
	"r18",
	"r18b",
	"r18d",
	"r18w",
	"r19",
	"r19b",
	"r19d",
	"r19w",
	"r20",
	"r20b",
	"r20d",
	"r20w",
	"r21",
	"r21b",
	"r21d",
	"r21w",
	"r22",
	"r22b",
	"r22d",
	"r22w",
	"r23",
	"r23b",
	"r23d",
	"r23w",
	"r24",
	"r24b",
	"r24d",
	"r24w",
	"r25",
	"r25b",
	"r25d",
	"r25w",
	"r26",
	"r26b",
	"r26d",
	"r26w",
	"r27",
	"r27b",
	"r27d",
	"r27w",
	"r28",
	"r28b",
	"r28d",
	"r28w",
	"r29",
	"r29b",
	"r29d",
	"r29w",
	"r30",
	"r30b",
	"r30d",
	"r30w",
	"r31",
	"r31b",
	"r31d",
	"r31w",
	"r8",
	"r8b",
	"r8d",
	"r8w",
	"r9",
	"r9b",
	"r9d",
	"r9w",
	"rax",
	"rbp",
	"rbx",
	"rcl",
	"rcpps",
	"rcpss",
	"rcr",
	"rcx",
	"rdfsbase",
	"rdgsbase",
	"rdi",
	"rdm",
	"rdmsr",
	"rdmsrlist",
	"rdpid",
	"rdpkru",
	"rdpmc",
	"rdrand",
	"rdseed",
	"rdshr",
	"rdsspd",
	"rdsspq",
	"rdtsc",
	"rdtscp",
	"rdx",
	"rel",
	"rep",
	"repe",
	"repne",
	"repnz",
	"repz",
	"required",
	"resb",
	"resd",
	"reso",
	"resq",
	"rest",
	"resw",
	"resy",
	"resz",
	"ret",
	"retd",
	"retf",
	"retfd",
	"retfq",
	"retfw",
	"retn",
	"retnd",
	"retnq",
	"retnw",
	"retq",
	"retw",
	"rmpadjust",
	"rol",
	"rolx",
	"ror",
	"rorx",
	"roundpd",
	"roundps",
	"roundsd",
	"roundss",
	"rsdc",
	"rsi",
	"rsldt",
	"rsm",
	"rsp",
	"rsqrtps",
	"rsqrtss",
	"rstorssp",
	"rsts",
	"safeseh",
	"sahf",
	"sal",
	"salc",
	"salx",
	"sar",
	"sarx",
	"saveprevssp",
	"sbb",
	"scasb",
	"scasd",
	"scasq",
	"scasw",
	"sectalign",
	"section",
	"seg",
	"segment",
	"segr6",
	"segr7",
	"senduipi",
	"serialize",
	"seta",
	"setae",
	"setaezu",
	"setazu",
	"setb",
	"setbe",
	"setbezu",
	"setbzu",
	"setc",
	"setczu",
	"sete",
	"setezu",
	"setg",
	"setge",
	"setgezu",
	"setgzu",
	"setl",
	"setle",
	"setlezu",
	"setlzu",
	"setna",
	"setnae",
	"setnaezu",
	"setnazu",
	"setnb",
	"setnbe",
	"setnbezu",
	"setnbzu",
	"setnc",
	"setnczu",
	"setne",
	"setnezu",
	"setng",
	"setnge",
	"setngezu",
	"setngzu",
	"setnl",
	"setnle",
	"setnlezu",
	"setnlzu",
	"setno",
	"setnozu",
	"setnp",
	"setnpzu",
	"setns",
	"setnszu",
	"setnz",
	"setnzzu",
	"seto",
	"setozu",
	"setp",
	"setpe",
	"setpezu",
	"setpo",
	"setpozu",
	"setpzu",
	"sets",
	"setssbsy",
	"setszu",
	"setz",
	"setzzu",
	"sfence",
	"sgdt",
	"sha1msg1",
	"sha1msg2",
	"sha1nexte",
	"sha1rnds4",
	"sha256msg1",
	"sha256msg2",
	"sha256rnds2",
	"shiftl",
	"shiftlb",
	"shiftld",
	"shiftlq",
	"shiftlw",
	"shiftr",
	"shiftrb",
	"shiftrd",
	"shiftrq",
	"shiftrw",
	"shl",
	"shlb",
	"shld",
	"shlq",
	"shlw",
	"shlx",
	"short",
	"shr",
	"shrb",
	"shrd",
	"shrq",
	"shrw",
	"shrx",
	"shufpd",
	"shufps",
	"si",
	"sidt",
	"sil",
	"skinit",
	"sldt",
	"slwpcb",
	"smint",
	"smintold",
	"smsw",
	"sp",
	"spl",
	"sqrtpd",
	"sqrtps",
	"sqrtsd",
	"sqrtss",
	"ss",
	"st0",
	"st1",
	"st2",
	"st3",
	"st4",
	"st5",
	"st6",
	"st7",
	"stac",
	"static",
	"stc",
	"std",
	"stgi",
	"sti",
	"stmxcsr",
	"stosb",
	"stosd",
	"stosq",
	"stosw",
	"str",
	"strict",
	"struc",
	"sttilecfg",
	"stui",
	"sub",
	"subpd",
	"subps",
	"subsd",
	"subss",
	"svdc",
	"svldt",
	"svts",
	"swapgs",
	"syscall",
	"sysenter",
	"sysexit",
	"sysret",
	"t1mskc",
	"t2rpntlvwz0",
	"t2rpntlvwz0rs",
	"t2rpntlvwz0rst1",
	"t2rpntlvwz0t1",
	"t2rpntlvwz1",
	"t2rpntlvwz1rs",
	"t2rpntlvwz1rst1",
	"t2rpntlvwz1t1",
	"tcmmimfp16ps",
	"tcmmrlfp16ps",
	"tconjtcmmimfp16ps",
	"tconjtfp16",
	"tcvtrowd2ps",
	"tcvtrowps2bf16h",
	"tcvtrowps2bf16l",
	"tcvtrowps2phh",
	"tcvtrowps2phl",
	"tdpbf16ps",
	"tdpbf8ps",
	"tdpbhf8ps",
	"tdpbssd",
	"tdpbsud",
	"tdpbusd",
	"tdpbuud",
	"tdpfp16ps",
	"tdphbf8ps",
	"tdphf8ps",
	"test",
	"testb",
	"testd",
	"testq",
	"testui",
	"testw",
	"tileloadd",
	"tileloaddrs",
	"tileloaddrst1",
	"tileloaddt1",
	"tilemovrow",
	"tilerelease",
	"tilestored",
	"tilezero",
	"times",
	"tmm0",
	"tmm1",
	"tmm2",
	"tmm3",
	"tmm4",
	"tmm5",
	"tmm6",
	"tmm7",
	"tmmultf32ps",
	"to",
	"tpause",
	"tr0",
	"tr1",
	"tr2",
	"tr3",
	"tr4",
	"tr5",
	"tr6",
	"tr7",
	"ttcmmimfp16ps",
	"ttcmmrlfp16ps",
	"ttdpbf16ps",
	"ttdpfp16ps",
	"ttmmultf32ps",
	"ttransposed",
	"tword",
	"tzcnt",
	"tzmsk",
	"ucomisd",
	"ucomiss",
	"ud0",
	"ud1",
	"ud2",
	"ud2a",
	"ud2b",
	"udb",
	"uiret",
	"umonitor",
	"umov",
	"umwait",
	"unpck",
	"unpckbw",
	"unpckd",
	"unpckdq",
	"unpckhpd",
	"unpckhps",
	"unpcklpd",
	"unpcklps",
	"unpckq",
	"unpckw",
	"unpckwd",
	"uppercase",
	"urdmsr",
	"use16",
	"use32",
	"use64",
	"useabs",
	"usebnd",
	"usenobnd",
	"userel",
	"uwrmsr",
	"v4dpwssd",
	"v4dpwssds",
	"v4fmaddps",
	"v4fmaddss",
	"v4fnmaddps",
	"v4fnmaddss",
	"vaddbf16",
	"vaddpd",
	"vaddph",
	"vaddps",
	"vaddsd",
	"vaddsh",
	"vaddss",
	"vaddsubpd",
	"vaddsubps",
	"vaesdec",
	"vaesdeclast",
	"vaesenc",
	"vaesenclast",
	"vaesimc",
	"vaeskeygenassist",
	"valignd",
	"valignq",
	"vandnpd",
	"vandnps",
	"vandpd",
	"vandps",
	"vbcstnebf162ps",
	"vbcstnebf16ps",
	"vbcstnesh2ps",
	"vblendmpd",
	"vblendmps",
	"vblendpd",
	"vblendps",
	"vblendvpd",
	"vblendvps",
	"vbroadcastf128",
	"vbroadcastf32x2",
	"vbroadcastf32x4",
	"vbroadcastf32x8",
	"vbroadcastf64x2",
	"vbroadcastf64x4",
	"vbroadcasti128",
	"vbroadcasti32x2",
	"vbroadcasti32x4",
	"vbroadcasti32x8",
	"vbroadcasti64x2",
	"vbroadcasti64x4",
	"vbroadcastsd",
	"vbroadcastss",
	"vcmpbf16",
	"vcmpeq_oqpd",
	"vcmpeq_oqps",
	"vcmpeq_oqsd",
	"vcmpeq_oqss",
	"vcmpeq_ospd",
	"vcmpeq_osps",
	"vcmpeq_ossd",
	"vcmpeq_osss",
	"vcmpeq_uqpd",
	"vcmpeq_uqps",
	"vcmpeq_uqsd",
	"vcmpeq_uqss",
	"vcmpeq_uspd",
	"vcmpeq_usps",
	"vcmpeq_ussd",
	"vcmpeq_usss",
	"vcmpeqpd",
	"vcmpeqps",
	"vcmpeqsd",
	"vcmpeqss",
	"vcmpfalse_oqpd",
	"vcmpfalse_oqps",
	"vcmpfalse_oqsd",
	"vcmpfalse_oqss",
	"vcmpfalse_ospd",
	"vcmpfalse_osps",
	"vcmpfalse_ossd",
	"vcmpfalse_osss",
	"vcmpfalsepd",
	"vcmpfalseps",
	"vcmpfalsesd",
	"vcmpfalsess",
	"vcmpge_oqpd",
	"vcmpge_oqps",
	"vcmpge_oqsd",
	"vcmpge_oqss",
	"vcmpge_ospd",
	"vcmpge_osps",
	"vcmpge_ossd",
	"vcmpge_osss",
	"vcmpgepd",
	"vcmpgeps",
	"vcmpgesd",
	"vcmpgess",
	"vcmpgt_oqpd",
	"vcmpgt_oqps",
	"vcmpgt_oqsd",
	"vcmpgt_oqss",
	"vcmpgt_ospd",
	"vcmpgt_osps",
	"vcmpgt_ossd",
	"vcmpgt_osss",
	"vcmpgtpd",
	"vcmpgtps",
	"vcmpgtsd",
	"vcmpgtss",
	"vcmple_oqpd",
	"vcmple_oqps",
	"vcmple_oqsd",
	"vcmple_oqss",
	"vcmple_ospd",
	"vcmple_osps",
	"vcmple_ossd",
	"vcmple_osss",
	"vcmplepd",
	"vcmpleps",
	"vcmplesd",
	"vcmpless",
	"vcmplt_oqpd",
	"vcmplt_oqps",
	"vcmplt_oqsd",
	"vcmplt_oqss",
	"vcmplt_ospd",
	"vcmplt_osps",
	"vcmplt_ossd",
	"vcmplt_osss",
	"vcmpltpd",
	"vcmpltps",
	"vcmpltsd",
	"vcmpltss",
	"vcmpneq_oqpd",
	"vcmpneq_oqps",
	"vcmpneq_oqsd",
	"vcmpneq_oqss",
	"vcmpneq_ospd",
	"vcmpneq_osps",
	"vcmpneq_ossd",
	"vcmpneq_osss",
	"vcmpneq_uqpd",
	"vcmpneq_uqps",
	"vcmpneq_uqsd",
	"vcmpneq_uqss",
	"vcmpneq_uspd",
	"vcmpneq_usps",
	"vcmpneq_ussd",
	"vcmpneq_usss",
	"vcmpneqpd",
	"vcmpneqps",
	"vcmpneqsd",
	"vcmpneqss",
	"vcmpnge_uqpd",
	"vcmpnge_uqps",
	"vcmpnge_uqsd",
	"vcmpnge_uqss",
	"vcmpnge_uspd",
	"vcmpnge_usps",
	"vcmpnge_ussd",
	"vcmpnge_usss",
	"vcmpngepd",
	"vcmpngeps",
	"vcmpngesd",
	"vcmpngess",
	"vcmpngt_uqpd",
	"vcmpngt_uqps",
	"vcmpngt_uqsd",
	"vcmpngt_uqss",
	"vcmpngt_uspd",
	"vcmpngt_usps",
	"vcmpngt_ussd",
	"vcmpngt_usss",
	"vcmpngtpd",
	"vcmpngtps",
	"vcmpngtsd",
	"vcmpngtss",
	"vcmpnle_uqpd",
	"vcmpnle_uqps",
	"vcmpnle_uqsd",
	"vcmpnle_uqss",
	"vcmpnle_uspd",
	"vcmpnle_usps",
	"vcmpnle_ussd",
	"vcmpnle_usss",
	"vcmpnlepd",
	"vcmpnleps",
	"vcmpnlesd",
	"vcmpnless",
	"vcmpnlt_uqpd",
	"vcmpnlt_uqps",
	"vcmpnlt_uqsd",
	"vcmpnlt_uqss",
	"vcmpnlt_uspd",
	"vcmpnlt_usps",
	"vcmpnlt_ussd",
	"vcmpnlt_usss",
	"vcmpnltpd",
	"vcmpnltps",
	"vcmpnltsd",
	"vcmpnltss",
	"vcmpord_qpd",
	"vcmpord_qps",
	"vcmpord_qsd",
	"vcmpord_qss",
	"vcmpord_spd",
	"vcmpord_sps",
	"vcmpord_ssd",
	"vcmpord_sss",
	"vcmpordpd",
	"vcmpordps",
	"vcmpordsd",
	"vcmpordss",
	"vcmppd",
	"vcmpph",
	"vcmpps",
	"vcmpsd",
	"vcmpsh",
	"vcmpss",
	"vcmptrue_uqpd",
	"vcmptrue_uqps",
	"vcmptrue_uqsd",
	"vcmptrue_uqss",
	"vcmptrue_uspd",
	"vcmptrue_usps",
	"vcmptrue_ussd",
	"vcmptrue_usss",
	"vcmptruepd",
	"vcmptrueps",
	"vcmptruesd",
	"vcmptruess",
	"vcmpunord_qpd",
	"vcmpunord_qps",
	"vcmpunord_qsd",
	"vcmpunord_qss",
	"vcmpunord_spd",
	"vcmpunord_sps",
	"vcmpunord_ssd",
	"vcmpunord_sss",
	"vcmpunordpd",
	"vcmpunordps",
	"vcmpunordsd",
	"vcmpunordss",
	"vcomisbf16",
	"vcomisd",
	"vcomish",
	"vcomiss",
	"vcompresspd",
	"vcompressps",
	"vcomxsd",
	"vcomxsh",
	"vcomxss",
	"vcvt2ph2bf8",
	"vcvt2ph2bf8s",
	"vcvt2ph2hf8",
	"vcvt2ph2hf8s",
	"vcvt2ps2phx",
	"vcvtbf162ibs",
	"vcvtbf162iubs",
	"vcvtbiasph2bf8",
	"vcvtbiasph2bf8s",
	"vcvtbiasph2hf8",
	"vcvtbiasph2hf8s",
	"vcvtdq2pd",
	"vcvtdq2ph",
	"vcvtdq2ps",
	"vcvthf82ph",
	"vcvtne2ps2bf16",
	"vcvtneebf162ps",
	"vcvtneeph2ps",
	"vcvtneobf162ps",
	"vcvtneoph2ps",
	"vcvtneps2bf16",
	"vcvtpd2dq",
	"vcvtpd2ph",
	"vcvtpd2ps",
	"vcvtpd2qq",
	"vcvtpd2udq",
	"vcvtpd2uqq",
	"vcvtph2bf8",
	"vcvtph2bf8s",
	"vcvtph2dq",
	"vcvtph2hf8",
	"vcvtph2hf8s",
	"vcvtph2ibs",
	"vcvtph2iubs",
	"vcvtph2pd",
	"vcvtph2ps",
	"vcvtph2psx",
	"vcvtph2qq",
	"vcvtph2udq",
	"vcvtph2uqq",
	"vcvtph2uw",
	"vcvtph2w",
	"vcvtps2dq",
	"vcvtps2ibs",
	"vcvtps2iubs",
	"vcvtps2pd",
	"vcvtps2ph",
	"vcvtps2phx",
	"vcvtps2qq",
	"vcvtps2udq",
	"vcvtps2uqq",
	"vcvtqq2pd",
	"vcvtqq2ph",
	"vcvtqq2ps",
	"vcvtsd2sh",
	"vcvtsd2si",
	"vcvtsd2ss",
	"vcvtsd2usi",
	"vcvtsh2sd",
	"vcvtsh2si",
	"vcvtsh2ss",
	"vcvtsh2usi",
	"vcvtsi2sd",
	"vcvtsi2sh",
	"vcvtsi2ss",
	"vcvtss2sd",
	"vcvtss2sh",
	"vcvtss2si",
	"vcvtss2usi",
	"vcvttbf162ibs",
	"vcvttbf162iubs",
	"vcvttpd2dq",
	"vcvttpd2dqs",
	"vcvttpd2qq",
	"vcvttpd2qqs",
	"vcvttpd2udq",
	"vcvttpd2udqs",
	"vcvttpd2uqq",
	"vcvttpd2uqqs",
	"vcvttph2dq",
	"vcvttph2ibs",
	"vcvttph2iubs",
	"vcvttph2qq",
	"vcvttph2udq",
	"vcvttph2uqq",
	"vcvttph2uw",
	"vcvttph2w",
	"vcvttps2dq",
	"vcvttps2dqs",
	"vcvttps2ibs",
	"vcvttps2iubs",
	"vcvttps2qq",
	"vcvttps2qqs",
	"vcvttps2udq",
	"vcvttps2udqs",
	"vcvttps2uqq",
	"vcvttps2uqqs",
	"vcvttsd2si",
	"vcvttsd2sis",
	"vcvttsd2usi",
	"vcvttsd2usis",
	"vcvttsh2si",
	"vcvttsh2usi",
	"vcvttss2si",
	"vcvttss2sis",
	"vcvttss2usi",
	"vcvttss2usis",
	"vcvtudq2pd",
	"vcvtudq2ph",
	"vcvtudq2ps",
	"vcvtuqq2pd",
	"vcvtuqq2ph",
	"vcvtuqq2ps",
	"vcvtusi2sd",
	"vcvtusi2sh",
	"vcvtusi2ss",
	"vcvtuw2ph",
	"vcvtw2ph",
	"vdbpsadbw",
	"vdivbf16",
	"vdivpd",
	"vdivph",
	"vdivps",
	"vdivsd",
	"vdivsh",
	"vdivss",
	"vdpbf16ps",
	"vdppd",
	"vdpphps",
	"vdpps",
	"vendscaleph",
	"vendscalesh",
	"verr",
	"verw",
	"vexp2pd",
	"vexp2ps",
	"vexpandpd",
	"vexpandps",
	"vextractf128",
	"vextractf32x4",
	"vextractf32x8",
	"vextractf64x2",
	"vextractf64x4",
	"vextracti128",
	"vextracti32x4",
	"vextracti32x8",
	"vextracti64x2",
	"vextracti64x4",
	"vextractps",
	"vfcmaddcph",
	"vfcmaddcsh",
	"vfcmulcpch",
	"vfcmulcph",
	"vfcmulcsh",
	"vfixupimmpd",
	"vfixupimmps",
	"vfixupimmsd",
	"vfixupimmss",
	"vfmadd123pd",
	"vfmadd123ps",
	"vfmadd123sd",
	"vfmadd123ss",
	"vfmadd132bf16",
	"vfmadd132pd",
	"vfmadd132ph",
	"vfmadd132ps",
	"vfmadd132sd",
	"vfmadd132sh",
	"vfmadd132ss",
	"vfmadd213bf16",
	"vfmadd213pd",
	"vfmadd213ph",
	"vfmadd213ps",
	"vfmadd213sd",
	"vfmadd213sh",
	"vfmadd213ss",
	"vfmadd231bf16",
	"vfmadd231pd",
	"vfmadd231ph",
	"vfmadd231ps",
	"vfmadd231sd",
	"vfmadd231sh",
	"vfmadd231ss",
	"vfmadd312pd",
	"vfmadd312ps",
	"vfmadd312sd",
	"vfmadd312ss",
	"vfmadd321pd",
	"vfmadd321ps",
	"vfmadd321sd",
	"vfmadd321ss",
	"vfmaddcph",
	"vfmaddcsh",
	"vfmaddpd",
	"vfmaddps",
	"vfmaddsd",
	"vfmaddss",
	"vfmaddsub123pd",
	"vfmaddsub123ps",
	"vfmaddsub132pd",
	"vfmaddsub132ph",
	"vfmaddsub132ps",
	"vfmaddsub213pd",
	"vfmaddsub213ph",
	"vfmaddsub213ps",
	"vfmaddsub231pd",
	"vfmaddsub231ph",
	"vfmaddsub231ps",
	"vfmaddsub312pd",
	"vfmaddsub312ps",
	"vfmaddsub321pd",
	"vfmaddsub321ps",
	"vfmaddsubpd",
	"vfmaddsubps",
	"vfmsub123pd",
	"vfmsub123ps",
	"vfmsub123sd",
	"vfmsub123ss",
	"vfmsub132bf16",
	"vfmsub132pd",
	"vfmsub132ph",
	"vfmsub132ps",
	"vfmsub132sd",
	"vfmsub132sh",
	"vfmsub132ss",
	"vfmsub213bf16",
	"vfmsub213pd",
	"vfmsub213ph",
	"vfmsub213ps",
	"vfmsub213sd",
	"vfmsub213sh",
	"vfmsub213ss",
	"vfmsub231bf16",
	"vfmsub231pd",
	"vfmsub231ph",
	"vfmsub231ps",
	"vfmsub231sd",
	"vfmsub231sh",
	"vfmsub231ss",
	"vfmsub312pd",
	"vfmsub312ps",
	"vfmsub312sd",
	"vfmsub312ss",
	"vfmsub321pd",
	"vfmsub321ps",
	"vfmsub321sd",
	"vfmsub321ss",
	"vfmsubadd123pd",
	"vfmsubadd123ps",
	"vfmsubadd132pd",
	"vfmsubadd132ph",
	"vfmsubadd132ps",
	"vfmsubadd213pd",
	"vfmsubadd213ph",
	"vfmsubadd213ps",
	"vfmsubadd231pd",
	"vfmsubadd231ph",
	"vfmsubadd231ps",
	"vfmsubadd312pd",
	"vfmsubadd312ps",
	"vfmsubadd321pd",
	"vfmsubadd321ps",
	"vfmsubaddpd",
	"vfmsubaddps",
	"vfmsubpd",
	"vfmsubps",
	"vfmsubsd",
	"vfmsubss",
	"vfmulcpch",
	"vfmulcph",
	"vfmulcsh",
	"vfnmadd123pd",
	"vfnmadd123ps",
	"vfnmadd123sd",
	"vfnmadd123ss",
	"vfnmadd132bf16",
	"vfnmadd132pd",
	"vfnmadd132ph",
	"vfnmadd132ps",
	"vfnmadd132sd",
	"vfnmadd132sh",
	"vfnmadd132ss",
	"vfnmadd213bf16",
	"vfnmadd213pd",
	"vfnmadd213ph",
	"vfnmadd213ps",
	"vfnmadd213sd",
	"vfnmadd213sh",
	"vfnmadd213ss",
	"vfnmadd231bf16",
	"vfnmadd231pd",
	"vfnmadd231ph",
	"vfnmadd231ps",
	"vfnmadd231sd",
	"vfnmadd231sh",
	"vfnmadd231ss",
	"vfnmadd312pd",
	"vfnmadd312ps",
	"vfnmadd312sd",
	"vfnmadd312ss",
	"vfnmadd321pd",
	"vfnmadd321ps",
	"vfnmadd321sd",
	"vfnmadd321ss",
	"vfnmaddpd",
	"vfnmaddps",
	"vfnmaddsd",
	"vfnmaddss",
	"vfnmsub123pd",
	"vfnmsub123ps",
	"vfnmsub123sd",
	"vfnmsub123ss",
	"vfnmsub132bf16",
	"vfnmsub132pd",
	"vfnmsub132ph",
	"vfnmsub132ps",
	"vfnmsub132sd",
	"vfnmsub132sh",
	"vfnmsub132ss",
	"vfnmsub213bf16",
	"vfnmsub213pd",
	"vfnmsub213ph",
	"vfnmsub213ps",
	"vfnmsub213sd",
	"vfnmsub213sh",
	"vfnmsub213ss",
	"vfnmsub231bf16",
	"vfnmsub231pd",
	"vfnmsub231ph",
	"vfnmsub231ps",
	"vfnmsub231sd",
	"vfnmsub231sh",
	"vfnmsub231ss",
	"vfnmsub312pd",
	"vfnmsub312ps",
	"vfnmsub312sd",
	"vfnmsub312ss",
	"vfnmsub321pd",
	"vfnmsub321ps",
	"vfnmsub321sd",
	"vfnmsub321ss",
	"vfnmsubpd",
	"vfnmsubps",
	"vfnmsubsd",
	"vfnmsubss",
	"vfpclassbf16",
	"vfpclasspd",
	"vfpclassph",
	"vfpclassps",
	"vfpclasssd",
	"vfpclasssh",
	"vfpclassss",
	"vfrczpd",
	"vfrczps",
	"vfrczsd",
	"vfrczss",
	"vgatherdpd",
	"vgatherdps",
	"vgatherpf0dpd",
	"vgatherpf0dps",
	"vgatherpf0qpd",
	"vgatherpf0qps",
	"vgatherpf1dpd",
	"vgatherpf1dps",
	"vgatherpf1qpd",
	"vgatherpf1qps",
	"vgatherqpd",
	"vgatherqps",
	"vgetexpbf16",
	"vgetexppd",
	"vgetexpph",
	"vgetexpps",
	"vgetexpsd",
	"vgetexpsh",
	"vgetexpss",
	"vgetmantbf16",
	"vgetmantpd",
	"vgetmantph",
	"vgetmantps",
	"vgetmantsd",
	"vgetmantsh",
	"vgetmantss",
	"vgetmaxph",
	"vgetmaxsh",
	"vgetminph",
	"vgetminsh",
	"vgf2p8affineinvqb",
	"vgf2p8affineqb",
	"vgf2p8mulb",
	"vhaddpd",
	"vhaddps",
	"vhsubpd",
	"vhsubps",
	"vinsertf128",
	"vinsertf32x4",
	"vinsertf32x8",
	"vinsertf64x2",
	"vinsertf64x4",
	"vinserti128",
	"vinserti32x4",
	"vinserti32x8",
	"vinserti64x2",
	"vinserti64x4",
	"vinsertps",
	"vlddqu",
	"vldmxcsr",
	"vldqqu",
	"vmaskmovdqu",
	"vmaskmovpd",
	"vmaskmovps",
	"vmaxbf16",
	"vmaxpd",
	"vmaxph",
	"vmaxps",
	"vmaxsd",
	"vmaxsh",
	"vmaxss",
	"vmcall",
	"vmclear",
	"vmfunc",
	"vmgexit",
	"vminbf16",
	"vminmaxbf16",
	"vminmaxpd",
	"vminmaxph",
	"vminmaxps",
	"vminmaxsd",
	"vminmaxsh",
	"vminmaxss",
	"vminpd",
	"vminph",
	"vminps",
	"vminsd",
	"vminsh",
	"vminss",
	"vmlaunch",
	"vmload",
	"vmmcall",
	"vmovapd",
	"vmovaps",
	"vmovd",
	"vmovddup",
	"vmovdqa",
	"vmovdqa32",
	"vmovdqa64",
	"vmovdqu",
	"vmovdqu16",
	"vmovdqu32",
	"vmovdqu64",
	"vmovdqu8",
	"vmovhlps",
	"vmovhpd",
	"vmovhps",
	"vmovlhps",
	"vmovlpd",
	"vmovlps",
	"vmovmskpd",
	"vmovmskps",
	"vmovntdq",
	"vmovntdqa",
	"vmovntpd",
	"vmovntps",
	"vmovntqq",
	"vmovq",
	"vmovqqa",
	"vmovqqu",
	"vmovsd",
	"vmovsh",
	"vmovshdup",
	"vmovsldup",
	"vmovss",
	"vmovupd",
	"vmovups",
	"vmovw",
	"vmpsadbw",
	"vmptrld",
	"vmptrst",
	"vmread",
	"vmresume",
	"vmrun",
	"vmsave",
	"vmulbf16",
	"vmulpd",
	"vmulph",
	"vmulps",
	"vmulsd",
	"vmulsh",
	"vmulss",
	"vmwrite",
	"vmxoff",
	"vmxon",
	"vorpd",
	"vorps",
	"vp2intersectd",
	"vp2intersectq",
	"vpabsb",
	"vpabsd",
	"vpabsq",
	"vpabsw",
	"vpackssdw",
	"vpacksswb",
	"vpackusdw",
	"vpackuswb",
	"vpaddb",
	"vpaddd",
	"vpaddq",
	"vpaddsb",
	"vpaddsw",
	"vpaddusb",
	"vpaddusw",
	"vpaddw",
	"vpalignr",
	"vpand",
	"vpandd",
	"vpandn",
	"vpandnd",
	"vpandnq",
	"vpandq",
	"vpavgb",
	"vpavgw",
	"vpblendd",
	"vpblendmb",
	"vpblendmd",
	"vpblendmq",
	"vpblendmw",
	"vpblendvb",
	"vpblendw",
	"vpbroadcastb",
	"vpbroadcastd",
	"vpbroadcastmb2q",
	"vpbroadcastmw2d",
	"vpbroadcastq",
	"vpbroadcastw",
	"vpclmulhqhqdq",
	"vpclmulhqlqdq",
	"vpclmullqhqdq",
	"vpclmullqlqdq",
	"vpclmulqdq",
	"vpcmov",
	"vpcmpb",
	"vpcmpd",
	"vpcmpeqb",
	"vpcmpeqd",
	"vpcmpeqq",
	"vpcmpequb",
	"vpcmpequd",
	"vpcmpequq",
	"vpcmpequw",
	"vpcmpeqw",
	"vpcmpestri",
	"vpcmpestrm",
	"vpcmpgeb",
	"vpcmpged",
	"vpcmpgeq",
	"vpcmpgeub",
	"vpcmpgeud",
	"vpcmpgeuq",
	"vpcmpgeuw",
	"vpcmpgew",
	"vpcmpgtb",
	"vpcmpgtd",
	"vpcmpgtq",
	"vpcmpgtub",
	"vpcmpgtud",
	"vpcmpgtuq",
	"vpcmpgtuw",
	"vpcmpgtw",
	"vpcmpistri",
	"vpcmpistrm",
	"vpcmpleb",
	"vpcmpled",
	"vpcmpleq",
	"vpcmpleub",
	"vpcmpleud",
	"vpcmpleuq",
	"vpcmpleuw",
	"vpcmplew",
	"vpcmpltb",
	"vpcmpltd",
	"vpcmpltq",
	"vpcmpltub",
	"vpcmpltud",
	"vpcmpltuq",
	"vpcmpltuw",
	"vpcmpltw",
	"vpcmpneqb",
	"vpcmpneqd",
	"vpcmpneqq",
	"vpcmpnequb",
	"vpcmpnequd",
	"vpcmpnequq",
	"vpcmpnequw",
	"vpcmpneqw",
	"vpcmpngtb",
	"vpcmpngtd",
	"vpcmpngtq",
	"vpcmpngtub",
	"vpcmpngtud",
	"vpcmpngtuq",
	"vpcmpngtuw",
	"vpcmpngtw",
	"vpcmpnleb",
	"vpcmpnled",
	"vpcmpnleq",
	"vpcmpnleub",
	"vpcmpnleud",
	"vpcmpnleuq",
	"vpcmpnleuw",
	"vpcmpnlew",
	"vpcmpnltb",
	"vpcmpnltd",
	"vpcmpnltq",
	"vpcmpnltub",
	"vpcmpnltud",
	"vpcmpnltuq",
	"vpcmpnltuw",
	"vpcmpnltw",
	"vpcmpq",
	"vpcmpub",
	"vpcmpud",
	"vpcmpuq",
	"vpcmpuw",
	"vpcmpw",
	"vpcomb",
	"vpcomd",
	"vpcompressb",
	"vpcompressd",
	"vpcompressq",
	"vpcompressw",
	"vpcomq",
	"vpcomub",
	"vpcomud",
	"vpcomuq",
	"vpcomuw",
	"vpcomw",
	"vpconflictd",
	"vpconflictq",
	"vpdpbssd",
	"vpdpbssds",
	"vpdpbsud",
	"vpdpbsuds",
	"vpdpbusd",
	"vpdpbusds",
	"vpdpbuud",
	"vpdpbuuds",
	"vpdpwssd",
	"vpdpwssds",
	"vpdpwsud",
	"vpdpwsuds",
	"vpdpwusd",
	"vpdpwusds",
	"vpdpwuud",
	"vpdpwuuds",
	"vperm2f128",
	"vperm2i128",
	"vpermb",
	"vpermd",
	"vpermi2b",
	"vpermi2d",
	"vpermi2pd",
	"vpermi2ps",
	"vpermi2q",
	"vpermi2w",
	"vpermilpd",
	"vpermilps",
	"vpermpd",
	"vpermps",
	"vpermq",
	"vpermt2b",
	"vpermt2d",
	"vpermt2pd",
	"vpermt2ps",
	"vpermt2q",
	"vpermt2w",
	"vpermw",
	"vpexpandb",
	"vpexpandd",
	"vpexpandq",
	"vpexpandw",
	"vpextrb",
	"vpextrd",
	"vpextrq",
	"vpextrw",
	"vpgatherdd",
	"vpgatherdq",
	"vpgatherqd",
	"vpgatherqq",
	"vphaddbd",
	"vphaddbq",
	"vphaddbw",
	"vphaddd",
	"vphadddq",
	"vphaddsw",
	"vphaddubd",
	"vphaddubq",
	"vphaddubw",
	"vphaddudq",
	"vphadduwd",
	"vphadduwq",
	"vphaddw",
	"vphaddwd",
	"vphaddwq",
	"vphminposuw",
	"vphsubbw",
	"vphsubd",
	"vphsubdq",
	"vphsubsw",
	"vphsubw",
	"vphsubwd",
	"vpinsrb",
	"vpinsrd",
	"vpinsrq",
	"vpinsrw",
	"vplzcntd",
	"vplzcntq",
	"vpmacsdd",
	"vpmacsdqh",
	"vpmacsdql",
	"vpmacssdd",
	"vpmacssdqh",
	"vpmacssdql",
	"vpmacsswd",
	"vpmacssww",
	"vpmacswd",
	"vpmacsww",
	"vpmadcsswd",
	"vpmadcswd",
	"vpmadd132ph",
	"vpmadd132sh",
	"vpmadd213ph",
	"vpmadd213sh",
	"vpmadd231ph",
	"vpmadd231sh",
	"vpmadd52huq",
	"vpmadd52luq",
	"vpmaddubsw",
	"vpmaddwd",
	"vpmaskmovd",
	"vpmaskmovq",
	"vpmaxsb",
	"vpmaxsd",
	"vpmaxsq",
	"vpmaxsw",
	"vpmaxub",
	"vpmaxud",
	"vpmaxuq",
	"vpmaxuw",
	"vpminsb",
	"vpminsd",
	"vpminsq",
	"vpminsw",
	"vpminub",
	"vpminud",
	"vpminuq",
	"vpminuw",
	"vpmovb2m",
	"vpmovd2m",
	"vpmovdb",
	"vpmovdw",
	"vpmovm2b",
	"vpmovm2d",
	"vpmovm2q",
	"vpmovm2w",
	"vpmovmskb",
	"vpmovq2m",
	"vpmovqb",
	"vpmovqd",
	"vpmovqw",
	"vpmovsdb",
	"vpmovsdw",
	"vpmovsqb",
	"vpmovsqd",
	"vpmovsqw",
	"vpmovswb",
	"vpmovsxbd",
	"vpmovsxbq",
	"vpmovsxbw",
	"vpmovsxdq",
	"vpmovsxwd",
	"vpmovsxwq",
	"vpmovusdb",
	"vpmovusdw",
	"vpmovusqb",
	"vpmovusqd",
	"vpmovusqw",
	"vpmovuswb",
	"vpmovw2m",
	"vpmovwb",
	"vpmovzxbd",
	"vpmovzxbq",
	"vpmovzxbw",
	"vpmovzxdq",
	"vpmovzxwd",
	"vpmovzxwq",
	"vpmsub132ph",
	"vpmsub132sh",
	"vpmsub213ph",
	"vpmsub213sh",
	"vpmsub231ph",
	"vpmsub231sh",
	"vpmuldq",
	"vpmulhrsw",
	"vpmulhuw",
	"vpmulhw",
	"vpmulld",
	"vpmullq",
	"vpmullw",
	"vpmultishiftqb",
	"vpmuludq",
	"vpnmadd132sh",
	"vpnmadd213sh",
	"vpnmadd231sh",
	"vpnmsub132sh",
	"vpnmsub213sh",
	"vpnmsub231sh",
	"vpopcntb",
	"vpopcntd",
	"vpopcntq",
	"vpopcntw",
	"vpor",
	"vpord",
	"vporq",
	"vpperm",
	"vprold",
	"vprolq",
	"vprolvd",
	"vprolvq",
	"vprord",
	"vprorq",
	"vprorvd",
	"vprorvq",
	"vprotb",
	"vprotd",
	"vprotq",
	"vprotw",
	"vpsadbw",
	"vpscatterdd",
	"vpscatterdq",
	"vpscatterqd",
	"vpscatterqq",
	"vpshab",
	"vpshad",
	"vpshaq",
	"vpshaw",
	"vpshlb",
	"vpshld",
	"vpshldd",
	"vpshldq",
	"vpshldvd",
	"vpshldvq",
	"vpshldvw",
	"vpshldw",
	"vpshlq",
	"vpshlw",
	"vpshrdd",
	"vpshrdq",
	"vpshrdvd",
	"vpshrdvq",
	"vpshrdvw",
	"vpshrdw",
	"vpshufb",
	"vpshufbitqmb",
	"vpshufd",
	"vpshufhw",
	"vpshuflw",
	"vpsignb",
	"vpsignd",
	"vpsignw",
	"vpslld",
	"vpslldq",
	"vpsllq",
	"vpsllvd",
	"vpsllvq",
	"vpsllvw",
	"vpsllw",
	"vpsrad",
	"vpsraq",
	"vpsravd",
	"vpsravq",
	"vpsravw",
	"vpsraw",
	"vpsrld",
	"vpsrldq",
	"vpsrlq",
	"vpsrlvd",
	"vpsrlvq",
	"vpsrlvw",
	"vpsrlw",
	"vpsubb",
	"vpsubd",
	"vpsubq",
	"vpsubsb",
	"vpsubsw",
	"vpsubusb",
	"vpsubusw",
	"vpsubw",
	"vpternlogd",
	"vpternlogq",
	"vptest",
	"vptestmb",
	"vptestmd",
	"vptestmq",
	"vptestmw",
	"vptestnmb",
	"vptestnmd",
	"vptestnmq",
	"vptestnmw",
	"vpunpckhbw",
	"vpunpckhdq",
	"vpunpckhqdq",
	"vpunpckhwd",
	"vpunpcklbw",
	"vpunpckldq",
	"vpunpcklqdq",
	"vpunpcklwd",
	"vpxor",
	"vpxord",
	"vpxorq",
	"vrangepd",
	"vrangeps",
	"vrangesd",
	"vrangess",
	"vrcp14pd",
	"vrcp14ps",
	"vrcp14sd",
	"vrcp14ss",
	"vrcp28pd",
	"vrcp28ps",
	"vrcp28sd",
	"vrcp28ss",
	"vrcpbf16",
	"vrcpph",
	"vrcpps",
	"vrcpsh",
	"vrcpss",
	"vreducebf16",
	"vreducepd",
	"vreduceph",
	"vreduceps",
	"vreducesd",
	"vreducesh",
	"vreducess",
	"vrndscalebf16",
	"vrndscalepd",
	"vrndscaleph",
	"vrndscaleps",
	"vrndscalesd",
	"vrndscalesh",
	"vrndscaless",
	"vroundpd",
	"vroundps",
	"vroundsd",
	"vroundss",
	"vrsqrt14pd",
	"vrsqrt14ps",
	"vrsqrt14sd",
	"vrsqrt14ss",
	"vrsqrt28pd",
	"vrsqrt28ps",
	"vrsqrt28sd",
	"vrsqrt28ss",
	"vrsqrtbf16",
	"vrsqrtph",
	"vrsqrtps",
	"vrsqrtsh",
	"vrsqrtss",
	"vscalefbf16",
	"vscalefpd",
	"vscalefph",
	"vscalefps",
	"vscalefsd",
	"vscalefsh",
	"vscalefss",
	"vscatterdpd",
	"vscatterdps",
	"vscatterpf0dpd",
	"vscatterpf0dps",
	"vscatterpf0qpd",
	"vscatterpf0qps",
	"vscatterpf1dpd",
	"vscatterpf1dps",
	"vscatterpf1qpd",
	"vscatterpf1qps",
	"vscatterqpd",
	"vscatterqps",
	"vsha512msg1",
	"vsha512msg2",
	"vsha512rnds2",
	"vshuff32x4",
	"vshuff64x2",
	"vshufi32x4",
	"vshufi64x2",
	"vshufpd",
	"vshufps",
	"vsm3msg1",
	"vsm3msg2",
	"vsm3rnds2",
	"vsm4key4",
	"vsm4rnds4",
	"vsqrtbf16",
	"vsqrtpd",
	"vsqrtph",
	"vsqrtps",
	"vsqrtsd",
	"vsqrtsh",
	"vsqrtss",
	"vstmxcsr",
	"vsubbf16",
	"vsubpd",
	"vsubph",
	"vsubps",
	"vsubsd",
	"vsubsh",
	"vsubss",
	"vtestpd",
	"vtestps",
	"vucomisd",
	"vucomish",
	"vucomiss",
	"vucomxsd",
	"vucomxsh",
	"vucomxss",
	"vunpckhpd",
	"vunpckhps",
	"vunpcklpd",
	"vunpcklps",
	"vxorpd",
	"vxorps",
	"vzeroall",
	"vzeroupper",
	"wait",
	"warning",
	"wbinvd",
	"wbnoinvd",
	"word",
	"wrfsbase",
	"wrgsbase",
	"wrmsr",
	"wrmsrlist",
	"wrmsrns",
	"wrpkru",
	"wrshr",
	"wrssd",
	"wrssq",
	"wrt",
	"wrussd",
	"wrussq",
	"xabort",
	"xacquire",
	"xadd",
	"xbegin",
	"xbts",
	"xchg",
	"xcryptcbc",
	"xcryptcfb",
	"xcryptctr",
	"xcryptecb",
	"xcryptofb",
	"xend",
	"xgetbv",
	"xlat",
	"xlatb",
	"xmm0",
	"xmm1",
	"xmm10",
	"xmm11",
	"xmm12",
	"xmm13",
	"xmm14",
	"xmm15",
	"xmm16",
	"xmm17",
	"xmm18",
	"xmm19",
	"xmm2",
	"xmm20",
	"xmm21",
	"xmm22",
	"xmm23",
	"xmm24",
	"xmm25",
	"xmm26",
	"xmm27",
	"xmm28",
	"xmm29",
	"xmm3",
	"xmm30",
	"xmm31",
	"xmm4",
	"xmm5",
	"xmm6",
	"xmm7",
	"xmm8",
	"xmm9",
	"xnor",
	"xnorb",
	"xnord",
	"xnorq",
	"xnorw",
	"xor",
	"xorb",
	"xord",
	"xorpd",
	"xorps",
	"xorq",
	"xorw",
	"xrelease",
	"xresldtrk",
	"xrstor",
	"xrstor64",
	"xrstors",
	"xrstors64",
	"xsave",
	"xsave64",
	"xsavec",
	"xsavec64",
	"xsaveopt",
	"xsaveopt64",
	"xsaves",
	"xsaves64",
	"xsetbv",
	"xsha1",
	"xsha256",
	"xstore",
	"xsusldtrk",
	"xtest",
	"ymm0",
	"ymm1",
	"ymm10",
	"ymm11",
	"ymm12",
	"ymm13",
	"ymm14",
	"ymm15",
	"ymm16",
	"ymm17",
	"ymm18",
	"ymm19",
	"ymm2",
	"ymm20",
	"ymm21",
	"ymm22",
	"ymm23",
	"ymm24",
	"ymm25",
	"ymm26",
	"ymm27",
	"ymm28",
	"ymm29",
	"ymm3",
	"ymm30",
	"ymm31",
	"ymm4",
	"ymm5",
	"ymm6",
	"ymm7",
	"ymm8",
	"ymm9",
	"yword",
	"zmm0",
	"zmm1",
	"zmm10",
	"zmm11",
	"zmm12",
	"zmm13",
	"zmm14",
	"zmm15",
	"zmm16",
	"zmm17",
	"zmm18",
	"zmm19",
	"zmm2",
	"zmm20",
	"zmm21",
	"zmm22",
	"zmm23",
	"zmm24",
	"zmm25",
	"zmm26",
	"zmm27",
	"zmm28",
	"zmm29",
	"zmm3",
	"zmm30",
	"zmm31",
	"zmm4",
	"zmm5",
	"zmm6",
	"zmm7",
	"zmm8",
	"zmm9",
	"zword"
];
//#endregion
//#region src/compiler-output/operands.ts
/**
* GCC's Intel size names and NASM's. Maps, like every table the input's words are looked up in, so
* that no word reads a property every object has (`constructor PTR`, `__proto__ PTR`).
*/
const SIZES = new Map([
	["byte", "byte"],
	["word", "word"],
	["dword", "dword"],
	["qword", "qword"],
	["tbyte", "tword"],
	["xmmword", "oword"]
]);
const UNSUPPORTED_SIZES = new Map([["ymmword", "a 32-byte operand needs AVX"], ["zmmword", "a 64-byte operand needs AVX-512"]]);
const GPR64 = [
	"rax",
	"rbx",
	"rcx",
	"rdx",
	"rsi",
	"rdi",
	"rbp",
	"rsp",
	"r8",
	"r9",
	"r10",
	"r11",
	"r12",
	"r13",
	"r14",
	"r15"
];
/** The general registers of x86-64 in every width, as GCC spells them. */
const GENERAL_REGISTERS = new Set([
	...GPR64,
	...[
		"eax",
		"ebx",
		"ecx",
		"edx",
		"esi",
		"edi",
		"ebp",
		"esp"
	],
	...[
		"ax",
		"bx",
		"cx",
		"dx",
		"si",
		"di",
		"bp",
		"sp"
	],
	...[
		"al",
		"bl",
		"cl",
		"dl",
		"ah",
		"bh",
		"ch",
		"dh",
		"sil",
		"dil",
		"bpl",
		"spl"
	],
	...[
		8,
		9,
		10,
		11,
		12,
		13,
		14,
		15
	].flatMap((n) => [
		`r${n}d`,
		`r${n}w`,
		`r${n}b`
	])
]);
const SEGMENT_REGISTERS = new Set([
	"es",
	"cs",
	"ss",
	"ds",
	"fs",
	"gs"
]);
/**
* What GNU as reads as a register in GCC's output: NASM's register names, which are GNU as's apart
* from NASM's own `st0`-`st7` and `segr6`-`segr7`, plus GNU as's `st` and its address-only names.
*/
const GAS_REGISTERS = new Set([
	...NASM_REGISTERS.filter((name) => !/^st[0-7]$|^segr[67]$/.test(name)),
	"st",
	"rip",
	"eip",
	"riz",
	"eiz"
]);
/** Whether GNU as reads `text` as a register, whatever its case. */
function isGasRegister(text) {
	return GAS_REGISTERS.has(text.toLowerCase());
}
/** Why a register outside the translator's set is rejected; the code is the Diagnostic's. */
function registerProblem(name) {
	if (/^mm[0-7]$/.test(name)) return {
		code: "unsupported-instruction",
		reason: "is an MMX register, and this Core's Blink is built without MMX"
	};
	if (/^ymm\d+$/.test(name)) return {
		code: "unsupported-instruction",
		reason: "is an AVX register"
	};
	if (/^(zmm\d+|xmm(1[6-9]|2\d|3[01]))$/.test(name)) return {
		code: "unsupported-instruction",
		reason: "is an AVX-512 register"
	};
	if (/^k[0-7]$/.test(name)) return {
		code: "unsupported-instruction",
		reason: "is an AVX-512 mask register"
	};
	if (/^r(1[6-9]|2\d|3[01])[bwd]?$/.test(name)) return {
		code: "unsupported-instruction",
		reason: "is an APX register"
	};
	if (/^tmm\d$/.test(name)) return {
		code: "unsupported-instruction",
		reason: "is an AMX register"
	};
	if (/^bnd\d$/.test(name)) return {
		code: "unsupported-instruction",
		reason: "is an MPX register"
	};
	if (SEGMENT_REGISTERS.has(name)) return {
		code: "unsupported-instruction",
		reason: "is a segment register"
	};
	if (/^(cr|dr|tr)\d+$/.test(name)) return {
		code: "unsupported-instruction",
		reason: "is a system register"
	};
	return {
		code: "unsupported-operand",
		reason: "cannot stand alone as an operand"
	};
}
function tokenize(operand) {
	const tokens = [];
	const text = operand.text;
	let index = 0;
	while (index < text.length) {
		const character = text[index];
		const column = operand.column + index;
		if (/\s/.test(character)) {
			index += 1;
			continue;
		}
		const ident = /^[A-Za-z_.$][A-Za-z0-9_.$]*/.exec(text.slice(index));
		if (ident) {
			tokens.push({
				kind: "ident",
				text: ident[0],
				column
			});
			index += ident[0].length;
			continue;
		}
		const number = /^[0-9][A-Za-z0-9_]*/.exec(text.slice(index));
		if (number) {
			if (/^\d+[bf]$/.test(number[0])) return {
				code: "unsupported-symbol",
				message: `\`${number[0]}\` refers to a numeric label, which the translator does not read`,
				column
			};
			tokens.push({
				kind: "number",
				text: number[0],
				column
			});
			index += number[0].length;
			continue;
		}
		if ("[](),+-*:".includes(character)) {
			tokens.push({
				kind: "punct",
				text: character,
				column
			});
			index += 1;
			continue;
		}
		if (character === "@") return {
			code: "unsupported-operand",
			message: `relocation operator \`${/^@[A-Za-z0-9_]*/.exec(text.slice(index))?.[0] ?? character}\` has no translation; the profile compiles with -fno-pie and without thread-local storage`,
			column
		};
		return {
			code: "unsupported-operand",
			message: `unexpected \`${character}\` in operand \`${text}\``,
			column
		};
	}
	return tokens;
}
const isPunct = (token, text) => token?.kind === "punct" && token.text === text;
const isWord = (token, word) => token?.kind === "ident" && token.text.toLowerCase() === word;
function shapeProblem(operand) {
	return {
		code: "unsupported-operand",
		message: `operand \`${operand.text}\` has a shape the translator does not read`,
		column: operand.column
	};
}
/** A number the operand grammar accepts, with its sign. */
function readNumber(tokens, at) {
	const negative = isPunct(tokens[at], "-");
	const token = tokens[negative ? at + 1 : at];
	if (token?.kind !== "number") return null;
	const value = parseInteger(token.text);
	if (value === null) return null;
	return {
		text: negative ? `-${token.text}` : token.text,
		value: negative ? -value : value,
		next: (negative ? at + 1 : at) + 1
	};
}
/**
* Reads one instruction operand of GCC's Intel syntax, as `ix86_print_operand` writes them: a
* register, `st(i)`, an integer, `OFFSET FLAT:sym±n`, a bare branch target, or memory, which is an
* optional `SIZE PTR`, an optional symbol and `[base±offset+index*scale]`, `[offset+index*scale]`
* or `[rip±offset]`, and for an indirect branch the whole of that in brackets once more.
*/
function parseOperand(operand) {
	const tokens = tokenize(operand);
	if (!Array.isArray(tokens)) return { problem: tokens };
	if (tokens.length === 0) return { problem: {
		code: "unsupported-operand",
		message: "empty operand",
		column: operand.column
	} };
	const [first, second] = tokens;
	const sizeName = first?.kind === "ident" ? first.text.toLowerCase() : "";
	if (first?.kind === "ident" && isWord(second, "ptr")) {
		const unsupported = UNSUPPORTED_SIZES.get(sizeName);
		if (unsupported) return { problem: {
			code: "unsupported-instruction",
			message: `\`${first.text} PTR\`: ${unsupported}`,
			column: first.column
		} };
		const size = SIZES.get(sizeName);
		if (!size) return { problem: shapeProblem(operand) };
		return parseMemory(operand, tokens.slice(2), size, false);
	}
	if (isPunct(first, "[") && isPunct(tokens[tokens.length - 1], "]") && isWord(tokens[2], "ptr")) {
		const innerSize = tokens[1]?.kind === "ident" ? SIZES.get(tokens[1].text.toLowerCase()) : void 0;
		if (!innerSize) return { problem: shapeProblem(operand) };
		return parseMemory(operand, tokens.slice(3, -1), innerSize, true);
	}
	if (isPunct(first, "[")) return parseMemory(operand, tokens, null, false);
	if (isWord(first, "offset") && isWord(second, "flat") && isPunct(tokens[2], ":")) {
		const symbol = tokens[3];
		if (symbol?.kind !== "ident") return { problem: shapeProblem(operand) };
		if (tokens.length === 4) return { operand: {
			kind: "address",
			symbol: {
				name: symbol.text,
				column: symbol.column
			},
			addend: ""
		} };
		const sign = tokens[4];
		const number = tokens[5];
		const value = number?.kind === "number" ? parseInteger(number.text) : null;
		if (tokens.length !== 6 || !(isPunct(sign, "+") || isPunct(sign, "-")) || value === null) return { problem: expressionProblem(operand) };
		return { operand: {
			kind: "address",
			symbol: {
				name: symbol.text,
				column: symbol.column
			},
			addend: `${sign.text}${number.text}`
		} };
	}
	if (first?.kind === "ident" && first.text.toLowerCase() === "st" && tokens.length === 4 && isPunct(second, "(") && isPunct(tokens[3], ")")) {
		const index = tokens[2]?.kind === "number" ? /^[0-7]$/.exec(tokens[2].text) : null;
		if (!index) return { problem: shapeProblem(operand) };
		return { operand: {
			kind: "register",
			name: `st${index[0]}`,
			registerClass: "f",
			x87: Number(index[0])
		} };
	}
	if (first?.kind === "ident" && tokens.length === 1) {
		const name = first.text.toLowerCase();
		if (!isGasRegister(name)) return { operand: {
			kind: "target",
			symbol: {
				name: first.text,
				column: first.column
			}
		} };
		const bare = {
			text: first.text,
			column: first.column
		};
		if (name === "st") return { operand: {
			kind: "register",
			name: "st0",
			registerClass: "f",
			x87: 0,
			bare
		} };
		if (GENERAL_REGISTERS.has(name)) return { operand: {
			kind: "register",
			name,
			registerClass: "g",
			bare
		} };
		if (/^xmm([0-9]|1[0-5])$/.test(name)) return { operand: {
			kind: "register",
			name,
			registerClass: "x",
			bare
		} };
		const problem = registerProblem(name);
		return { problem: {
			code: problem.code,
			message: `\`${first.text}\` ${problem.reason}`,
			column: first.column,
			register: bare
		} };
	}
	if (first?.kind === "ident" && isPunct(second, "[")) return parseMemory(operand, tokens, null, false);
	if (first?.kind === "ident" && SEGMENT_REGISTERS.has(first.text.toLowerCase()) && isPunct(second, ":")) return { problem: segmentProblem(first) };
	const number = readNumber(tokens, 0);
	if (number && number.next === tokens.length) return { operand: {
		kind: "immediate",
		text: number.text
	} };
	if (first?.kind === "number" && parseInteger(first.text) === null) return { problem: {
		code: "unsupported-operand",
		message: `\`${first.text}\` is not an integer the translator reads`,
		column: first.column
	} };
	return { problem: expressionProblem(operand) };
}
function expressionProblem(operand) {
	return {
		code: "unsupported-operand",
		message: `operand \`${operand.text}\` is an expression beyond an integer, a symbol, or a symbol plus or minus an integer`,
		column: operand.column
	};
}
function segmentProblem(token) {
	const why = /^[fg]s$/i.test(token.text) ? "GCC writes it for thread-local storage and the stack protector" : "GCC writes it for an absolute address";
	return {
		code: "unsupported-operand",
		message: `segment override \`${token.text}:\` has no translation; ${why}`,
		column: token.column
	};
}
function parseMemory(operand, tokens, size, indirect) {
	let at = 0;
	const head = tokens[0];
	if (head?.kind === "ident" && SEGMENT_REGISTERS.has(head.text.toLowerCase()) && isPunct(tokens[1], ":")) return { problem: segmentProblem(head) };
	let symbol = null;
	if (head?.kind === "ident" && isPunct(tokens[1], "[")) {
		symbol = {
			name: head.text,
			column: head.column
		};
		at = 1;
	}
	if (!isPunct(tokens[at], "[") || !isPunct(tokens[tokens.length - 1], "]")) return { problem: shapeProblem(operand) };
	const inner = tokens.slice(at + 1, -1);
	if (inner.some((token) => isPunct(token, "[") || isPunct(token, "]"))) return { problem: shapeProblem(operand) };
	let index = 0;
	let base = null;
	let offset = null;
	let indexRegister = null;
	let scale = null;
	const baseToken = inner[0];
	if (baseToken?.kind === "ident") {
		const name = baseToken.text.toLowerCase();
		if (name !== "rip" && !GPR64.includes(name)) return { problem: addressRegisterProblem(baseToken) };
		base = name;
		index = 1;
		if (isPunct(inner[1], "+") || isPunct(inner[1], "-")) {
			const value = inner[2]?.kind === "number" ? parseInteger(inner[2].text) : null;
			if (value !== null) {
				offset = {
					text: `${inner[1].text === "-" ? "-" : ""}${inner[2].text}`,
					value: inner[1].text === "-" ? -value : value
				};
				index = 3;
			}
		}
	} else {
		const number = readNumber(inner, 0);
		if (!number) return { problem: shapeProblem(operand) };
		offset = {
			text: number.text,
			value: number.value
		};
		index = number.next;
	}
	if (isPunct(inner[index], "+") && inner[index + 1]?.kind === "ident") {
		const register = inner[index + 1];
		const name = register.text.toLowerCase();
		if (!GPR64.includes(name) || name === "rsp") return { problem: addressRegisterProblem(register) };
		indexRegister = name;
		index += 2;
		if (isPunct(inner[index], "*")) {
			const factor = inner[index + 1];
			if (factor?.kind !== "number" || ![
				"1",
				"2",
				"4",
				"8"
			].includes(factor.text)) return { problem: shapeProblem(operand) };
			scale = factor.text;
			index += 2;
		}
	}
	if (index !== inner.length) return { problem: shapeProblem(operand) };
	if (base === "rip" && (indexRegister || !symbol)) return { problem: shapeProblem(operand) };
	if (!base && !indexRegister) return { problem: {
		code: "unsupported-operand",
		message: `operand \`${operand.text}\` is an absolute address, which the translator does not read`,
		column: operand.column
	} };
	return { operand: {
		kind: "memory",
		size,
		symbol,
		base,
		offset: offset ? offset.text : null,
		index: indexRegister,
		scale,
		indirect
	} };
}
function addressRegisterProblem(token) {
	return {
		code: "unsupported-operand",
		message: `\`${token.text}\` is not a 64-bit base or index register the translator reads in an address`,
		column: token.column
	};
}
/** Whether an offset of a memory operand is zero, which NASM needs no `+0` for after a symbol. */
function isZero(text) {
	return parseInteger(text.replace(/^-/, "")) === 0n;
}
/** The operand in NASM syntax, `nasmName` spelling each symbol. */
function renderOperand(operand, nasmName) {
	switch (operand.kind) {
		case "register": return operand.name;
		case "x87-to": return `to ${operand.name}`;
		case "immediate": return operand.text;
		case "address": return `${nasmName(operand.symbol.name)}${operand.addend}`;
		case "target": return nasmName(operand.symbol.name);
		case "memory": {
			const signed = (text) => text.startsWith("-") ? text : `+${text}`;
			let address;
			if (operand.base === "rip") address = `rel ${nasmName(operand.symbol.name)}${operand.offset && !isZero(operand.offset) ? signed(operand.offset) : ""}`;
			else {
				address = operand.symbol ? nasmName(operand.symbol.name) : "";
				if (operand.base) address += `${address ? "+" : ""}${operand.base}`;
				if (operand.offset !== null) if (operand.base) address += signed(operand.offset);
				else if (operand.symbol) address += isZero(operand.offset) ? "" : signed(operand.offset);
				else address += operand.offset;
				if (operand.index) address += `+${operand.index}${operand.scale ? `*${operand.scale}` : ""}`;
			}
			return `${operand.size ? `${operand.size} ` : ""}[${address}]`;
		}
	}
}
/** The operand kind an instruction-set form names: `g`, `x`, `f`, `m` or `i`. */
function operandKind(operand) {
	switch (operand.kind) {
		case "register": return operand.registerClass;
		case "x87-to": return "f";
		case "memory": return "m";
		default: return "i";
	}
}
/** The symbols an operand names, in the order it names them. */
function operandSymbols(operand) {
	if (operand.kind === "address" || operand.kind === "target") return [operand.symbol];
	if (operand.kind === "memory" && operand.symbol) return [operand.symbol];
	return [];
}
//#endregion
//#region src/compiler-output/instructions.ts
/** The prefixes GCC writes as words of their own, which NASM spells the same. */
const PREFIXES = new Set([
	"rep",
	"repe",
	"repz",
	"repne",
	"repnz",
	"lock"
]);
/** GNU as prefix words with no NASM spelling the translator writes, or no place in the profile. */
const UNSUPPORTED_PREFIXES = new Set([
	"data16",
	"data32",
	"addr16",
	"addr32",
	"rex",
	"rex64",
	"rex2",
	"notrack",
	"bnd",
	"xacquire",
	"xrelease",
	"cs",
	"ds",
	"es",
	"fs",
	"gs",
	"ss"
]);
/** A one-operand shift or rotate is by one in GNU as; NASM wants the count written. */
const SHIFTS = new Set([
	"sal",
	"shl",
	"sar",
	"shr",
	"rol",
	"ror",
	"rcl",
	"rcr"
]);
/** The instructions whose operand may be a bare symbol: a branch target, never a memory operand. */
const BRANCHES = new Set([
	"call",
	"jmp",
	"jcxz",
	"jecxz",
	"jrcxz",
	"loop",
	"loope",
	"loopne",
	"loopnz",
	"loopz",
	...[
		"a",
		"ae",
		"b",
		"be",
		"c",
		"e",
		"g",
		"ge",
		"l",
		"le",
		"na",
		"nae",
		"nb",
		"nbe",
		"nc",
		"ne",
		"ng",
		"nge",
		"nl",
		"nle",
		"no",
		"np",
		"ns",
		"nz",
		"o",
		"p",
		"pe",
		"po",
		"s",
		"z"
	].map((condition) => `j${condition}`)
]);
/** x87 arithmetic, whose two-register forms milestone 1's matrix verifies (plan note 2). */
const X87_ARITHMETIC = new Set([
	"fadd",
	"fsub",
	"fsubr",
	"fmul",
	"fdiv",
	"fdivr"
]);
const X87_POPPING = new Set([
	"faddp",
	"fsubp",
	"fsubrp",
	"fmulp",
	"fdivp",
	"fdivrp"
]);
/** Comparisons with `st` first, as the corpus has them. */
const X87_COMPARISONS = new Set([
	"fcomi",
	"fcomip",
	"fucomi",
	"fucomip"
]);
/** One-register x87 instructions, which mean the same to GNU as and NASM. */
const X87_SINGLE = new Set([
	"fld",
	"fst",
	"fstp",
	"fxch",
	"fcom",
	"fcomp",
	"fucom",
	"fucomp",
	"ffree"
]);
/** The instruction set the profile allows, for messages. */
const ALLOWED_SET = "the x86-64 baseline, x87, SSE, SSE2 and SSE3";
/**
* What inline assembly may use besides that set, with its forms: `syscall`, the instruction a Linux
* program makes its system calls with, which Blink runs as Linux does. GCC's own output never has
* it, so only an `#APP` block may.
*/
const INLINE_ASSEMBLY_INSTRUCTIONS = new Map([["syscall", "_"]]);
/** Where inline assembly's own rules apply, the message's addition to {@link ALLOWED_SET}. */
const INLINE_ALLOWED_SET = `${ALLOWED_SET}, and \`syscall\` in inline assembly`;
/** What an AT&T-syntax diagnostic adds: why, and what to write instead. */
const INTEL_SYNTAX = "the profile compiles with -masm=intel, so inline assembly is written in Intel syntax (`mov eax, 1`, not `movl $1, %eax`)";
/** A first word and the rest of the statement after the whitespace that ends it. */
const WORDS = /^(\S+)(?:\s+([\s\S]*))?$/;
/**
* Reads an instruction statement and translates it: GCC's operands into NASM's, a count for
* one-operand shifts, the x87 register forms NASM accepts, and the instruction-set check.
*/
function translateInstruction(body, options = {}) {
	const inline = options.inlineAssembly === true;
	const words = WORDS.exec(body.text);
	if (!words) return problem("unsupported-instruction", `\`${body.text}\` is not an instruction the translator reads`, body.column);
	let mnemonic = {
		text: words[1],
		column: body.column
	};
	let rest = words[2] ?? "";
	let restColumn = body.column + body.text.length - rest.length;
	let prefix = null;
	if (UNSUPPORTED_PREFIXES.has(mnemonic.text.toLowerCase())) return problem("unsupported-instruction", prefixMessage(mnemonic.text), mnemonic.column);
	if (PREFIXES.has(mnemonic.text.toLowerCase())) {
		const next = WORDS.exec(rest);
		if (!next) return problem("unsupported-instruction", `prefix \`${mnemonic.text}\` without an instruction`, mnemonic.column);
		prefix = mnemonic.text;
		const column = restColumn;
		mnemonic = {
			text: next[1],
			column
		};
		rest = next[2] ?? "";
		restColumn = body.column + body.text.length - rest.length;
		const lower = mnemonic.text.toLowerCase();
		if (UNSUPPORTED_PREFIXES.has(lower)) return problem("unsupported-instruction", prefixMessage(mnemonic.text), mnemonic.column);
		if (PREFIXES.has(lower)) return problem("unsupported-instruction", `a second prefix, \`${mnemonic.text}\`, has no translation`, mnemonic.column);
	}
	const name = mnemonic.text.toLowerCase();
	const pieces = splitCommas({
		text: rest,
		column: restColumn
	});
	if (inline) {
		const att = attSyntax(body, mnemonic, name, pieces);
		if (att) return problem("unsupported-instruction", `${att.message}; ${INTEL_SYNTAX}`, att.column);
	}
	if (!/^[a-z][a-z0-9]*$/.test(name)) return problem("unsupported-instruction", `\`${mnemonic.text}\` is not an instruction the translator reads`, mnemonic.column);
	const entry = NASM_INSTRUCTION_SET.get(name);
	if (!entry) return problem("unsupported-instruction", `NASM 3.00 has no instruction \`${mnemonic.text}\``, mnemonic.column);
	const parsed = [];
	const problems = [];
	for (const piece of pieces) {
		const result = parseOperand(piece);
		if ("problem" in result) problems.push(result.problem);
		else parsed.push(result.operand);
	}
	if (problems.length) return { problems };
	if (inline && name !== "lea") {
		const unsized = parsed.findIndex((operand) => operand.kind === "memory" && operand.size === null);
		if (unsized >= 0) {
			const { text, column } = pieces[unsized];
			return problem("unsupported-operand", `memory operand \`${text}\` has no size, which NASM and GNU as do not read alike; name its size as GCC does, such as \`DWORD PTR ${text}\``, column);
		}
	}
	for (const operand of parsed) {
		if (operand.kind === "target" && !BRANCHES.has(name)) return problem("unsupported-operand", `\`${operand.symbol.name}\` alone is a memory operand to GNU as but an immediate to NASM; GCC writes \`${operand.symbol.name}[rip]\` or \`OFFSET FLAT:${operand.symbol.name}\` for those`, operand.symbol.column);
		if (operand.kind === "memory" && operand.indirect && name !== "call" && name !== "jmp") return problem("unsupported-operand", "only an indirect `call` or `jmp` takes a bracketed memory operand", mnemonic.column);
	}
	const x87 = translateX87(name, parsed, mnemonic);
	if ("problems" in x87) return x87;
	let operands = x87.operands;
	if (SHIFTS.has(name) && operands.length === 1) operands = [...operands, {
		kind: "immediate",
		text: "1"
	}];
	const kinds = operands.map(operandKind);
	const [allowed, rejected] = entry;
	const admitted = inline ? INLINE_ASSEMBLY_INSTRUCTIONS.get(name) : void 0;
	if ([allowed, admitted].some((list) => list && list.split("|").some((form) => formMatches(form, kinds)))) return { instruction: {
		prefix,
		mnemonic: mnemonic.text,
		operands
	} };
	const forms = rejected ? rejected.split("|").map((form) => form.split("=")) : [];
	const matching = forms.filter(([form]) => form === "*" || formMatches(form, kinds));
	const all = [...new Set((matching.length ? matching : forms).flatMap(([, indices]) => indices.split("+")))].map((index) => NASM_REJECTION_REASONS[Number(index)]);
	const legacy = all.filter((reason) => !reason.includes("APX"));
	const reasons = legacy.length ? legacy : all;
	const which = allowed || admitted ? " in this form" : "";
	const why = reasons.length ? reasons.join(" or ") : "has no form with these operands";
	return problem("unsupported-instruction", `\`${mnemonic.text}\`${which} ${why}; the profile allows ${inline ? INLINE_ALLOWED_SET : ALLOWED_SET}`, mnemonic.column);
}
/** AT&T's operand-size suffixes, which GNU as reads on a mnemonic and NASM never does. */
const ATT_SUFFIXES = new Set([
	"b",
	"w",
	"l",
	"q"
]);
/**
* The first sign that an instruction of inline assembly is in AT&T syntax, which GCC passes through
* unchanged, or null: a `%` before a register, which no Intel operand has; a `$` before an
* immediate; or a mnemonic NASM lacks that is one of its own with an AT&T size suffix (`movl`).
*/
function attSyntax(body, mnemonic, name, operands) {
	const percent = body.text.indexOf("%");
	if (percent >= 0) return {
		message: `\`${/^%[A-Za-z0-9_.$]*/.exec(body.text.slice(percent))[0]}\` is AT&T syntax`,
		column: body.column + percent
	};
	const immediate = operands.find((operand) => operand.text.startsWith("$"));
	if (immediate) return {
		message: `\`${immediate.text}\` is an AT&T immediate`,
		column: immediate.column
	};
	if (!NASM_INSTRUCTION_SET.has(name) && ATT_SUFFIXES.has(name.slice(-1)) && NASM_INSTRUCTION_SET.has(name.slice(0, -1))) return {
		message: `\`${mnemonic.text}\` is \`${name.slice(0, -1)}\` with an AT&T size suffix`,
		column: mnemonic.column
	};
	return null;
}
/** Whether operand kinds fit a form of the instruction-set table, such as `g,gm` or `_`. */
function formMatches(form, kinds) {
	const expected = form === "_" ? [] : form.split(",");
	return expected.length === kinds.length && expected.every((accepted, index) => accepted.includes(kinds[index]));
}
/**
* NASM 3.00 rejects every two-register x87 spelling (plan note 2), so `fop st, st(i)` becomes
* `fop sti`, `fopp st(i), st` becomes `fopp sti` and a non-popping `fop st(i), st` becomes
* `fop to sti`: exactly the forms milestone 1's x87 matrix verifies, plus the comparisons and
* one-register forms of the corpus. Any other x87 register form is an error.
*/
function translateX87(name, operands, mnemonic) {
	const stack = operands.map((operand) => operand.kind === "register" && operand.registerClass === "f" ? operand : null);
	const registers = stack.filter((operand) => operand !== null);
	const [first, second] = stack;
	const outside = () => problem("unsupported-instruction", `\`${mnemonic.text}\` with these x87 operands is outside the forms the translator verifies`, mnemonic.column);
	if (X87_ARITHMETIC.has(name)) {
		if (operands.length === 1 && operands[0].kind === "memory") return { operands: [...operands] };
		if (operands.length !== 2 || !first || !second) return outside();
		if (first.x87 === 0) return { operands: [second] };
		if (second.x87 === 0) return { operands: [{
			kind: "x87-to",
			name: first.name
		}] };
		return outside();
	}
	if (X87_POPPING.has(name)) {
		if (operands.length === 2 && first && second && second.x87 === 0) return { operands: [first] };
		return outside();
	}
	if (X87_COMPARISONS.has(name)) {
		if (operands.length === 2 && first && second && first.x87 === 0) return { operands: [second] };
		return outside();
	}
	if (X87_SINGLE.has(name)) {
		if (operands.length <= 1) return { operands: [...operands] };
		return outside();
	}
	if (registers.length) return outside();
	return { operands: [...operands] };
}
function prefixMessage(prefix) {
	if (prefix.toLowerCase() === "notrack") return "prefix `notrack` (from -fcf-protection) has no exact NASM 3.00 equivalent; the profile compiles with -fcf-protection=none";
	return `prefix \`${prefix}\` has no translation`;
}
function problem(code, message, column) {
	return { problems: [{
		code,
		message,
		column
	}] };
}
//#endregion
//#region src/compiler-output/locations.ts
/** `.loc` options that change nothing about which source line an instruction came from. */
const IGNORED_OPTIONS = new Set([
	"discriminator",
	"is_stmt",
	"view"
]);
/**
* The compiler's own source locations: `.file N "name"` declares a file number, and `.loc N line
* column` makes that file and line current for the instructions after it, until another `.loc`, a
* section directive or `.cfi_endproc`.
*/
var LocationTracker = class {
	files = /* @__PURE__ */ new Map();
	location = null;
	constructor(diagnostics) {
		this.diagnostics = diagnostics;
	}
	get current() {
		return this.location;
	}
	clear() {
		this.location = null;
	}
	/** `.file "name"`, `.file N "name"` or `.file N "directory" "name"`. */
	file(body, inputLine) {
		const words = splitWords(body);
		if (words.length === 1 && words[0].text.startsWith("\"")) return;
		const number = words[0] && /^(?:0|[1-9][0-9]*)$/.test(words[0].text) ? Number(words[0].text) : null;
		const strings = words.slice(1);
		if (number === null || strings.length < 1 || strings.length > 2) {
			this.unreadable(inputLine, `\`.file ${body.text}\` is not a form the translator reads`, body.column);
			return;
		}
		const decoded = decodeGasString(strings[strings.length - 1]);
		if ("error" in decoded) {
			this.unreadable(inputLine, `\`.file\`: ${decoded.error}`, strings[strings.length - 1].column);
			return;
		}
		const name = new TextDecoder().decode(decoded.bytes);
		const known = this.files.get(number);
		if (known !== void 0 && known !== name) {
			this.unreadable(inputLine, `\`.file ${number}\` is declared again as "${name}" after "${known}"`, body.column);
			return;
		}
		this.files.set(number, name);
	}
	/** `.loc file line [column] [option value]...`; an unreadable one leaves no location. */
	loc(body, inputLine) {
		this.location = null;
		const [fileWord, lineWord, ...rest] = splitWords(body);
		const integer = (word) => word && /^(?:0|[1-9][0-9]*)$/.test(word.text) ? Number(word.text) : null;
		const fileNumber = integer(fileWord);
		const line = integer(lineWord);
		if (fileNumber === null || line === null) {
			this.unreadable(inputLine, `\`.loc ${body.text}\` has no file and line numbers`, body.column);
			return;
		}
		let column = 0;
		let index = 0;
		if (rest[0] && integer(rest[0]) !== null) {
			column = integer(rest[0]);
			index = 1;
		}
		while (index < rest.length) {
			const option = rest[index];
			if (!IGNORED_OPTIONS.has(option.text) || rest[index + 1] === void 0) {
				this.unreadable(inputLine, `\`.loc\` option \`${option.text}\` is not one the translator reads`, option.column);
				return;
			}
			index += 2;
		}
		const file = this.files.get(fileNumber);
		if (file === void 0) {
			this.unreadable(inputLine, `\`.loc\` names file ${fileNumber}, which no \`.file\` declared`, fileWord.column);
			return;
		}
		this.location = {
			file,
			line,
			column
		};
	}
	unreadable(inputLine, message, column) {
		this.diagnostics.warning("unreadable-location", inputLine, message, column, null);
	}
};
//#endregion
//#region src/compiler-output/names.ts
const RESERVED = new Set(NASM_RESERVED_NAMES);
/** NASM copies at most this many characters of an identifier (`IDLEN_MAX - 1` in `include/nasm.h`). */
const NASM_IDENTIFIER_LIMIT = 4095;
/** Whether NASM reads `name` as an instruction, register, keyword, directive or standard macro. */
function isReservedName(name) {
	return RESERVED.has(name.toLowerCase());
}
/** GCC's assembler-local labels, which NASM would scope to the previous ordinary label. */
function isLocalLabel(name) {
	return name.startsWith(".L");
}
/**
* The labels GCC writes only for debug information and call-frame tables, which the translation
* drops: function and block boundaries, variable locations, and the text and debug section anchors.
*/
function isDebugLabel(name) {
	return /^\.L(?:FB|FE|BB|BE|VL)\d+$/.test(name) || /^\.Le?text\d+$/.test(name) || /^\.Ldebug\w*$/.test(name);
}
/** Why a symbol name cannot be translated, or null when it can. */
function symbolNameProblem(name) {
	if (!GAS_SYMBOL.test(name)) return `\`${name}\` is not a symbol name the translator reads`;
	if (name.startsWith("$")) return `\`${name}\` starts with \`$\`, which NASM reads as an escape rather than part of the name`;
	if (name.startsWith(".") && !isLocalLabel(name)) return `\`${name}\` starts with \`.\`, which NASM reads as a label local to the previous one`;
	if (name.length >= NASM_IDENTIFIER_LIMIT) return `\`${name.slice(0, 40)}…\` is longer than the ${NASM_IDENTIFIER_LIMIT} characters NASM keeps of a name`;
	return null;
}
/**
* How the output spells each name: a `.L` label loses its dot and gains `_` until it differs from
* every other name of the unit, and a name NASM reserves is `$`-escaped.
*/
var NameMap = class {
	spelled = /* @__PURE__ */ new Map();
	escapedAny = false;
	/** `unitNames` are every name the unit defines or references. */
	constructor(unitNames) {
		this.unitNames = unitNames;
	}
	/** The name as the output spells it. */
	nasmName(name) {
		const known = this.spelled.get(name);
		if (known !== void 0) return known;
		let renamed = name;
		if (isLocalLabel(name)) {
			renamed = name.slice(1);
			while (this.unitNames.has(renamed)) renamed = `_${renamed}`;
		}
		const spelling = isReservedName(renamed) ? `$${renamed}` : renamed;
		this.spelled.set(name, spelling);
		return spelling;
	}
	/** Use while emitting: the same as {@link nasmName}, recording whether the output escapes a name. */
	emit(name) {
		const spelling = this.nasmName(name);
		if (spelling.startsWith("$")) this.escapedAny = true;
		return spelling;
	}
	/** Whether any name emitted so far is `$`-escaped, which the header must allow for. */
	entries() {
		return [...this.spelled];
	}
	get escapes() {
		return this.escapedAny;
	}
};
//#endregion
//#region src/compiler-output/sections.ts
/**
* The alignment NASM's ELF backend gives each section unless told otherwise (`output/outelf.c`,
* `elf_known_sections`; `.init_array` gets the pointer size).
*/
const NASM_DEFAULT_ALIGNMENT = {
	".text": 16,
	".rodata": 4,
	".data": 4,
	".bss": 4,
	".init_array": 8
};
const RULES = [
	{
		matches: (name) => family(name, ".text"),
		family: ".text",
		flags: ["ax"],
		types: ["@progbits"]
	},
	{
		matches: (name) => family(name, ".data.rel.ro"),
		family: ".rodata",
		flags: ["aw"],
		types: ["@progbits"]
	},
	{
		matches: (name) => family(name, ".rodata"),
		family: ".rodata",
		flags: [
			"a",
			"aM",
			"aMS"
		],
		types: ["@progbits"]
	},
	{
		matches: (name) => family(name, ".data"),
		family: ".data",
		flags: ["aw"],
		types: ["@progbits"]
	},
	{
		matches: (name) => family(name, ".bss"),
		family: ".bss",
		flags: ["aw"],
		types: ["@nobits"]
	},
	{
		matches: (name) => name === ".init_array",
		family: ".init_array",
		flags: ["aw", "a"],
		types: ["@init_array"]
	}
];
function family(name, base) {
	return name === base || name.startsWith(`${base}.`);
}
/** Sections whose contents are debug information or metadata that a static link does not need. */
function isDropped(name) {
	return name.startsWith(".debug_") || name === ".note.GNU-stack" || name === ".note.gnu.property";
}
/** Why GCC would have written each section the translation rejects. */
function unsupportedReason(name) {
	if (name === ".tdata" || name === ".tbss" || family(name, ".tdata") || family(name, ".tbss")) return "thread-local storage";
	if (/^\.(?:init|fini)_array\.\d+$/.test(name)) return "a constructor or destructor with a priority";
	if (name === ".fini_array" || name === ".dtors") return "a destructor run at exit";
	if (name === ".preinit_array" || name === ".ctors") return "a constructor table version 1 does not run";
	if (name === ".eh_frame" || name === ".gcc_except_table") return "exception handling";
	return "a section outside the version 1 rules";
}
/** Classifies a `.section` directive's arguments, `name[,"flags"[,@type[,…]]]`. */
function classifySection(args) {
	const nameToken = args[0];
	if (!nameToken || !nameToken.text) return {
		kind: "unsupported",
		message: "`.section` without a name",
		column: nameToken?.column ?? 1
	};
	const name = nameToken.text;
	if (!/^[A-Za-z0-9_.$-]+$/.test(name)) return {
		kind: "unsupported",
		message: `section name \`${name}\` is not one the translator reads`,
		column: nameToken.column
	};
	const flags = args[1];
	if (name === ".note.GNU-stack" && flags && /^"[A-Za-z?]*x[A-Za-z?]*"$/.test(flags.text)) return {
		kind: "unsupported",
		message: `section \`${name}\` with flags ${flags.text} (an executable stack, which GCC asks for when a nested function's trampoline runs on the stack) has no translation`,
		column: flags.column
	};
	if (isDropped(name)) return { kind: "dropped" };
	const rule = RULES.find((candidate) => candidate.matches(name));
	if (!rule) return {
		kind: "unsupported",
		message: `section \`${name}\` (${unsupportedReason(name)}) has no translation`,
		column: nameToken.column
	};
	const problem = attributeProblem(rule, args);
	if (problem) return {
		kind: "unsupported",
		message: `section \`${name}\` ${problem.message}`,
		column: problem.column
	};
	return {
		kind: "kept",
		family: rule.family
	};
}
/** The flags, type and extra fields must be what GCC writes for the family, or nothing at all. */
function attributeProblem(rule, args) {
	const [, flagsToken, typeToken, ...rest] = args;
	if (!flagsToken) return null;
	const flagsMatch = /^"([A-Za-z?]*)"$/.exec(flagsToken.text);
	if (!flagsMatch) return {
		message: `has unreadable flags \`${flagsToken.text}\``,
		column: flagsToken.column
	};
	const flags = flagsMatch[1];
	const grouped = flags.includes("G");
	const base = flags.replace("G", "");
	if (!rule.flags.includes(base) || flags.indexOf("G") !== flags.lastIndexOf("G")) return {
		message: `has flags "${flags}", where GCC writes ${rule.flags.map((f) => `"${f}"`).join(" or ")}`,
		column: flagsToken.column
	};
	if (typeToken && !rule.types.includes(typeToken.text)) return {
		message: `has type \`${typeToken.text}\`, where GCC writes \`${rule.types[0]}\``,
		column: typeToken.column
	};
	if (!typeToken && (grouped || base.includes("M"))) return {
		message: "has merge or group flags without a type",
		column: flagsToken.column
	};
	let index = 0;
	if (base.includes("M")) {
		const entrySize = rest[index];
		if (!entrySize || !/^[1-9][0-9]*$/.test(entrySize.text)) return {
			message: "has a merge flag without an entry size",
			column: entrySize?.column ?? flagsToken.column
		};
		index += 1;
	}
	if (grouped) {
		const group = rest[index];
		if (!group || !/^[A-Za-z_.$][A-Za-z0-9_.$]*$/.test(group.text)) return {
			message: "has a group flag without a group name",
			column: group?.column ?? flagsToken.column
		};
		index += 1;
		if (rest[index]?.text === "comdat") index += 1;
	}
	const extra = rest[index];
	if (extra) return {
		message: `has an extra field \`${extra.text}\``,
		column: extra.column
	};
	return null;
}
/** What `.text`, `.data` and `.bss` written as directives of their own switch to. */
function bareSectionFamily(directive) {
	if (directive === ".text") return ".text";
	if (directive === ".data") return ".data";
	if (directive === ".bss") return ".bss";
	return null;
}
//#endregion
//#region src/compiler-output/analyze.ts
const DATA_DIRECTIVES = new Map([
	[".byte", {
		directive: "db",
		bits: 8
	}],
	[".value", {
		directive: "dw",
		bits: 16
	}],
	[".short", {
		directive: "dw",
		bits: 16
	}],
	[".word", {
		directive: "dw",
		bits: 16
	}],
	[".long", {
		directive: "dd",
		bits: 32
	}],
	[".int", {
		directive: "dd",
		bits: 32
	}],
	[".quad", {
		directive: "dq",
		bits: 64
	}]
]);
/** What a dropped section holds: debug data, read by nothing in the translation. */
const DROPPED_CONTENT = new Set([
	".byte",
	".value",
	".short",
	".word",
	".long",
	".int",
	".quad",
	".uleb128",
	".sleb128",
	".string",
	".asciz",
	".ascii",
	".zero",
	".align",
	".p2align"
]);
/**
* Directives GNU as has that the version 1 rules do not translate, with what GCC uses them for. A
* Map, like every table a word of the input is looked up in, so that no word reads a property every
* object has.
*/
const UNSUPPORTED_DIRECTIVES = new Map([
	[".previous", "a section stack"],
	[".pushsection", "a section stack"],
	[".popsection", "a section stack"],
	[".subsection", "subsections"],
	[".balign", "alignment GCC writes as `.align` or `.p2align`"],
	[".rept", "repetition"],
	[".org", "absolute positioning"],
	[".symver", "symbol versioning"],
	[".equ", "symbol assignment"],
	[".equiv", "symbol assignment"],
	[".eqv", "symbol assignment"],
	[".weakref", "weak references"],
	[".lcomm", "local common storage, which GCC writes as `.local` and `.comm`"],
	[".uleb128", "variable-length data outside debug information"],
	[".sleb128", "variable-length data outside debug information"],
	[".att_syntax", "AT&T syntax"]
]);
/**
* The line markers GCC frames each `asm` statement's text with inside an `#APP` block: the source
* line and file it was written at (`# 13 "src/main.c" 1`, the file name unescaped), then a return
* to the file before it (`# 0 "" 2`). `.loc` already gives the same place.
*/
const LINE_MARKER = /^# (?:[1-9][0-9]* ".*" 1|0 "" 2)$/;
/**
* The first pass: every line read once, in order, into output statements and the facts about
* symbols the later passes need, with a Diagnostic for every construct outside the rules.
*/
function analyze(input, rules, diagnostics, lineLocations) {
	const locations = new LocationTracker(diagnostics);
	/** Null where code alignment turned out to align no function. */
	const statements = [];
	const labels = [];
	const globals = /* @__PURE__ */ new Map();
	const weak = /* @__PURE__ */ new Map();
	const locals = /* @__PURE__ */ new Map();
	const commons = [];
	const aliases = [];
	const uniqueObjects = [];
	const references = /* @__PURE__ */ new Map();
	const mentions = /* @__PURE__ */ new Map();
	const bareRegisters = [];
	const rejectedRegisters = [];
	const constructors = [];
	const sectionAlignment = /* @__PURE__ */ new Map();
	const idents = [];
	let section = {
		kind: "kept",
		family: ".text"
	};
	/**
	* Between `#APP` and `#NO_APP`: inline assembly, the text of `asm` statements with GCC's
	* operands substituted in, among GCC's own `.loc`, `.cfi_*` and alignment directives. Each line
	* is read by the rules for GCC's output, plus `syscall` and minus memory operands without a
	* size, so it must be an instruction or directive GCC itself could have written. A file-scope
	* `asm` opens a block that GCC may never close, which changes nothing about the lines after it.
	*/
	let inlineAssembly = false;
	/**
	* Plan note 8: code alignment waits to learn what it aligns, the next position in code. A label
	* other than a `.L` label there, before the next instruction, is a function's entry, which keeps
	* it: C++ pointers to member functions use the address's low bit, and `aligned(N)` functions
	* promise their alignment. Only `.L` labels there make it loop or jump-target alignment, which
	* only affects speed and is dropped, keeping Step free of NOP runs. Section switches and other
	* families' contents do not end the wait, since every code section flattens into one: GCC's hot
	* and cold partitioning puts `.section .text.unlikely`, `.Ltext_cold0:` and `.text` between a
	* function's alignment and its label.
	*/
	const pendingCodeAlignment = [];
	const settleCodeAlignment = (kept) => {
		for (const { index, bytes } of pendingCodeAlignment) if (kept) sectionAlignment.set(".text", Math.max(sectionAlignment.get(".text") ?? 1, bytes));
		else statements[index] = null;
		pendingCodeAlignment.length = 0;
	};
	const mention = (name, line, column) => {
		if (!mentions.has(name)) mentions.set(name, {
			name,
			line,
			column
		});
	};
	const reference = (symbol, line) => {
		mention(symbol.name, line, symbol.column);
		if (!references.has(symbol.name)) references.set(symbol.name, {
			name: symbol.name,
			line,
			column: symbol.column
		});
	};
	const record = (map, use) => {
		const list = map.get(use.name) ?? [];
		list.push(use);
		map.set(use.name, list);
	};
	/** A symbol directive's one name, or null after reporting why it is not one. */
	const symbolArgument = (token, line, directive) => {
		if (!token || !token.text) {
			diagnostics.error("unsupported-symbol", line, `\`${directive.text}\` without a symbol name`, directive.column);
			return null;
		}
		const problem = symbolNameProblem(token.text);
		if (problem) {
			diagnostics.error("unsupported-symbol", line, problem, token.column);
			return null;
		}
		return {
			name: token.text,
			line,
			column: token.column
		};
	};
	const keptFamily = () => section.kind === "kept" ? section.family : null;
	const onSection = (next, line, family) => {
		section = next;
		locations.clear();
		if (family) statements.push({
			kind: "section",
			line,
			family
		});
	};
	const onLabel = (name, line) => {
		const problem = symbolNameProblem(name.text);
		if (problem) {
			diagnostics.error("unsupported-symbol", line, problem, name.column);
			return;
		}
		const fate = section.kind === "rejected" ? "rejected" : section.kind === "kept" && !isDebugLabel(name.text) ? "kept" : "dropped";
		labels.push({
			name: name.text,
			line,
			column: name.column,
			fate
		});
		if (fate !== "kept") return;
		mention(name.text, line, name.column);
		statements.push({
			kind: "label",
			line,
			symbol: {
				name: name.text,
				column: name.column
			}
		});
		if (keptFamily() === ".text" && !isLocalLabel(name.text)) settleCodeAlignment(true);
	};
	const onDirective = (nameToken, body, line) => {
		const name = nameToken.text.toLowerCase();
		const family = keptFamily();
		if (name.startsWith(".cfi_")) {
			if (name === ".cfi_endproc") locations.clear();
			return;
		}
		switch (name) {
			case ".file":
				locations.file(body, line);
				return;
			case ".loc":
				locations.loc(body, line);
				return;
			case ".ident": {
				const decoded = body.text ? decodeGasString(body) : null;
				idents.push({
					line,
					text: decoded && "bytes" in decoded ? new TextDecoder().decode(decoded.bytes) : null,
					column: nameToken.column
				});
				return;
			}
			case ".intel_syntax":
				if (body.text !== "noprefix") diagnostics.error("unsupported-directive", line, `\`.intel_syntax ${body.text}\`: the rules read GCC's \`noprefix\` Intel syntax`, nameToken.column);
				return;
			case ".text":
			case ".data":
			case ".bss": {
				if (body.text) {
					diagnostics.error("unsupported-directive", line, `\`${nameToken.text} ${body.text}\`: subsections have no translation`, body.column);
					onSection({ kind: "rejected" }, line, null);
					return;
				}
				const bare = bareSectionFamily(name);
				onSection({
					kind: "kept",
					family: bare
				}, line, bare);
				return;
			}
			case ".section": {
				const classified = classifySection(splitCommas(body));
				if (classified.kind === "unsupported") {
					diagnostics.error("unsupported-section", line, classified.message, classified.column);
					onSection({ kind: "rejected" }, line, null);
				} else if (classified.kind === "dropped") onSection({ kind: "dropped" }, line, null);
				else onSection({
					kind: "kept",
					family: classified.family
				}, line, classified.family);
				return;
			}
			case ".globl":
			case ".global":
			case ".weak": {
				const args = splitCommas(body);
				if (args.length > 1) {
					diagnostics.error("unsupported-directive", line, `\`${nameToken.text}\` with more than one symbol`, args[1].column);
					return;
				}
				const symbol = symbolArgument(args[0], line, nameToken);
				if (!symbol) return;
				mention(symbol.name, line, symbol.column);
				record(name === ".weak" ? weak : globals, symbol);
				statements.push({
					kind: "binding",
					line,
					symbol: {
						name: symbol.name,
						column: symbol.column
					}
				});
				return;
			}
			case ".local": {
				const args = splitCommas(body);
				if (args.length > 1) {
					diagnostics.error("unsupported-directive", line, "`.local` with more than one symbol", args[1].column);
					return;
				}
				const symbol = symbolArgument(args[0], line, nameToken);
				if (!symbol) return;
				mention(symbol.name, line, symbol.column);
				record(locals, symbol);
				return;
			}
			case ".hidden": {
				const symbol = symbolArgument(splitCommas(body)[0], line, nameToken);
				if (symbol) mention(symbol.name, line, symbol.column);
				return;
			}
			case ".protected":
			case ".internal":
				diagnostics.error("unsupported-symbol", line, `visibility \`${nameToken.text}\` has no translation; only \`.hidden\` is dropped`, nameToken.column);
				return;
			case ".size": {
				const symbol = symbolArgument(splitCommas(body)[0], line, nameToken);
				if (symbol) mention(symbol.name, line, symbol.column);
				return;
			}
			case ".type":
				onType(nameToken, body, line);
				return;
			case ".comm":
				onCommon(nameToken, body, line);
				return;
			case ".set": {
				const [aliasToken, targetToken, extra] = splitCommas(body);
				const alias = symbolArgument(aliasToken, line, nameToken);
				if (!alias) return;
				mention(alias.name, line, alias.column);
				const target = targetToken && /^([^\s+-]+)(?:\s*([+-])\s*(\S+))?$/.exec(targetToken.text);
				const magnitude = target?.[3] === void 0 ? 0n : parseInteger(target[3]);
				if (!target || extra || symbolNameProblem(target[1]) || magnitude === null) {
					diagnostics.error("unsupported-symbol", line, `\`.set ${body.text}\` is not an alias of a label`, targetToken?.column ?? nameToken.column);
					return;
				}
				mention(target[1], line, targetToken.column);
				aliases.push({
					alias,
					target: {
						name: target[1],
						line,
						column: targetToken.column
					},
					offset: target[2] === "-" ? -magnitude : magnitude
				});
				return;
			}
		}
		const unsupported = UNSUPPORTED_DIRECTIVES.get(name);
		if (unsupported && !(section.kind === "dropped" && DROPPED_CONTENT.has(name))) {
			diagnostics.error("unsupported-directive", line, `\`${nameToken.text}\` (${unsupported}) has no translation`, nameToken.column);
			return;
		}
		if (section.kind === "dropped" && DROPPED_CONTENT.has(name)) return;
		if (section.kind === "rejected") return;
		if (name === ".align" || name === ".p2align") {
			onAlign(nameToken, body, line, family);
			return;
		}
		if (name === ".zero") {
			if (!dataAllowed(nameToken, line, family, [
				".rodata",
				".data",
				".bss"
			])) return;
			const count = splitCommas(body);
			if ((count.length === 1 ? parseInteger(count[0].text) : null) === null) {
				diagnostics.error("unsupported-directive", line, `\`.zero ${body.text}\` is not a byte count the translator reads`, body.column);
				return;
			}
			statements.push({
				kind: "zero",
				line,
				count: count[0].text,
				family
			});
			return;
		}
		if (name === ".string" || name === ".asciz" || name === ".ascii") {
			if (!dataAllowed(nameToken, line, family, [".rodata", ".data"])) return;
			const strings = [];
			const args = splitCommas(body);
			if (args.length === 0) {
				diagnostics.error("unsupported-directive", line, `\`${nameToken.text}\` without a string`, nameToken.column);
				return;
			}
			for (const arg of args) {
				const decoded = decodeGasString(arg);
				if ("error" in decoded) {
					diagnostics.error("unsupported-directive", line, decoded.error, arg.column);
					return;
				}
				strings.push(decoded.bytes);
			}
			statements.push({
				kind: "string",
				line,
				strings,
				terminated: name !== ".ascii"
			});
			return;
		}
		const data = DATA_DIRECTIVES.get(name);
		if (data) {
			onData(nameToken, body, line, family, data.directive, data.bits);
			return;
		}
		diagnostics.error("unsupported-directive", line, `\`${nameToken.text}\` has no translation`, nameToken.column);
	};
	const dataAllowed = (nameToken, line, family, allowed) => {
		if (allowed.includes(family)) return true;
		const where = family === ".text" ? "a code section" : family === ".bss" ? "`.bss`, which holds only zeroed storage" : "`.init_array`, which holds only constructor addresses";
		diagnostics.error("unsupported-section", line, `\`${nameToken.text}\` in ${where} has no translation`, nameToken.column);
		return false;
	};
	const onData = (nameToken, body, line, family, directive, bits) => {
		const initArray = family === ".init_array";
		if (initArray && directive !== "dq") {
			dataAllowed(nameToken, line, family, []);
			return;
		}
		if (!initArray && !dataAllowed(nameToken, line, family, [".rodata", ".data"])) return;
		const args = splitCommas(body);
		if (args.length === 0) {
			diagnostics.error("unsupported-directive", line, `\`${nameToken.text}\` without a value`, nameToken.column);
			return;
		}
		const values = [];
		for (const arg of args) {
			const value = readDataValue(arg, bits);
			if ("problem" in value) {
				diagnostics.error(value.code, line, value.problem, arg.column);
				return;
			}
			values.push(value);
		}
		if (initArray) {
			const [entry] = values;
			if (values.length !== 1 || entry.kind !== "symbol" || entry.addend) {
				diagnostics.error("unsupported-operand", line, `\`.init_array\` entry \`${body.text}\` is not a constructor's symbol`, body.column);
				return;
			}
			constructors.push({
				name: entry.symbol.name,
				line,
				column: entry.symbol.column
			});
		}
		for (const value of values) if (value.kind === "symbol") reference(value.symbol, line);
		statements.push({
			kind: "data",
			line,
			directive,
			values
		});
	};
	const onAlign = (nameToken, body, line, family) => {
		const args = splitCommas(body);
		const amount = args[0] ? parseInteger(args[0].text) : null;
		const extras = args.slice(1);
		if (!(amount !== null && extras.length <= 2 && extras.every((arg) => arg.text === "" || parseInteger(arg.text) !== null))) {
			diagnostics.error("unsupported-directive", line, `\`${nameToken.text} ${body.text}\` is not an alignment the translator reads`, body.column);
			return;
		}
		const p2 = nameToken.text.toLowerCase() === ".p2align";
		if (p2 && amount > 30n || !p2 && (amount < 1n || amount > 1n << 30n || (amount & amount - 1n) !== 0n)) {
			diagnostics.error("unsupported-directive", line, `\`${nameToken.text} ${body.text}\` is not a power-of-two alignment`, body.column);
			return;
		}
		const bytes = p2 ? 2 ** Number(amount) : Number(amount);
		const [fill, maximumSkip] = extras;
		if (family === ".text") {
			if (maximumSkip?.text) return;
			if (fill?.text && (parseInteger(fill.text) ?? 0n) > 255n) {
				diagnostics.error("unsupported-directive", line, `\`${nameToken.text} ${body.text}\` has a fill value that does not fit in a byte`, fill.column);
				return;
			}
			pendingCodeAlignment.push({
				index: statements.length,
				bytes
			});
			statements.push({
				kind: "align",
				line,
				bytes,
				family,
				fill: fill?.text || null
			});
			return;
		}
		if (extras.some((arg) => arg.text !== "")) {
			const what = maximumSkip?.text ? "a maximum skip" : "a fill value";
			diagnostics.error("unsupported-directive", line, `\`${nameToken.text} ${body.text}\` has ${what}, which only code alignment may have`, body.column);
			return;
		}
		sectionAlignment.set(family, Math.max(sectionAlignment.get(family) ?? 1, bytes));
		statements.push({
			kind: "align",
			line,
			bytes,
			family,
			fill: "0"
		});
	};
	const onType = (nameToken, body, line) => {
		const [symbolToken, typeToken, extra] = splitCommas(body);
		const symbol = symbolArgument(symbolToken, line, nameToken);
		if (!symbol) return;
		mention(symbol.name, line, symbol.column);
		const type = typeToken?.text;
		if (!extra && (type === "@function" || type === "@object")) return;
		if (!extra && type === "@gnu_unique_object") {
			if (rules.gnuUniqueObject === "weak-object") {
				uniqueObjects.push(symbol);
				return;
			}
			diagnostics.error("unsupported-symbol", line, `\`.type ${symbol.name}, @gnu_unique_object\` has no translation yet (gate 7)`, typeToken.column);
			return;
		}
		const why = type === "@gnu_indirect_function" ? ": dropping it would call the resolver as if it were the function" : "";
		diagnostics.error("unsupported-symbol", line, `\`.type ${body.text}\` has no translation${why}`, typeToken?.column ?? nameToken.column);
	};
	const onCommon = (nameToken, body, line) => {
		const [symbolToken, sizeToken, alignToken, extra] = splitCommas(body);
		const symbol = symbolArgument(symbolToken, line, nameToken);
		if (!symbol) return;
		mention(symbol.name, line, symbol.column);
		const size = sizeToken ? parseInteger(sizeToken.text) : null;
		const alignment = alignToken ? parseInteger(alignToken.text) : null;
		if (size === null || alignment === null || extra || alignment < 1n || (alignment & alignment - 1n) !== 0n || alignment > 1n << 30n) {
			diagnostics.error("unsupported-directive", line, `\`.comm ${body.text}\` is not a common symbol with a size and a power-of-two alignment`, body.column);
			return;
		}
		commons.push({
			...symbol,
			alignment: Number(alignment)
		});
		statements.push({
			kind: "common",
			line,
			symbol: {
				name: symbol.name,
				column: symbol.column
			},
			size: sizeToken.text,
			alignment: Number(alignment)
		});
	};
	const onInstruction = (body, line) => {
		if (keptFamily() === ".text") settleCodeAlignment(false);
		if (section.kind === "rejected") return;
		if (section.kind === "dropped" || section.family !== ".text") {
			const where = section.kind === "dropped" ? "a dropped debug or note section" : `\`${section.family}\``;
			diagnostics.error("unsupported-section", line, `instruction in ${where}, outside code`, body.column);
			return;
		}
		const result = translateInstruction(body, { inlineAssembly });
		if ("problems" in result) {
			for (const problem of result.problems) if (problem.register) {
				const use = {
					name: problem.register.text,
					line,
					column: problem.register.column
				};
				rejectedRegisters.push({
					use,
					problem
				});
			} else diagnostics.error(problem.code, line, problem.message, problem.column);
			return;
		}
		const symbols = result.instruction.operands.flatMap(operandSymbols);
		const invalid = symbols.map((symbol) => [symbol, symbolNameProblem(symbol.name)]).filter(([, problem]) => problem);
		for (const [symbol, problem] of invalid) diagnostics.error("unsupported-symbol", line, problem, symbol.column);
		if (invalid.length) return;
		for (const symbol of symbols) reference(symbol, line);
		for (const operand of result.instruction.operands) if (operand.kind === "register" && operand.bare) bareRegisters.push({
			name: operand.bare.text,
			line,
			column: operand.bare.column
		});
		statements.push({
			kind: "instruction",
			line,
			instruction: result.instruction,
			location: locations.current
		});
	};
	const onStatement = (statement, line) => {
		switch (statement.kind) {
			case "label":
				onLabel(statement.name, line);
				return;
			case "numeric-label":
				if (section.kind !== "kept") return;
				diagnostics.error("unsupported-symbol", line, `numeric label \`${statement.name.text}:\` has no translation${inlineAssembly ? "; name the label instead, made unique with `%=`" : ""}`, statement.name.column);
				return;
			case "quoted-label":
				diagnostics.error("unsupported-symbol", line, `quoted symbol name ${statement.name.text} has no translation`, statement.name.column);
				return;
			case "directive":
				onDirective(statement.name, statement.body, line);
				return;
			case "assignment":
				diagnostics.error("unsupported-directive", line, `assignment to \`${statement.name.text}\` (symbol assignment) has no translation`, statement.name.column);
				return;
			case "instruction":
				onInstruction(statement.body, line);
				return;
			case "unreadable":
				diagnostics.error("unsupported-directive", line, `\`${statement.body.text}\` is not a statement the translator reads`, statement.body.column);
				return;
		}
	};
	/**
	* `#APP` and `#NO_APP` open and close inline assembly, inside which the line markers are GCC's
	* own. Any other comment is an error: GCC's output has none under -fno-verbose-asm, and inline
	* assembly is read without them, as one instruction or directive per line.
	*/
	const onComment = (comment, line) => {
		if (!inlineAssembly && comment.text === "#APP") {
			inlineAssembly = true;
			return;
		}
		if (inlineAssembly && comment.text === "#NO_APP") {
			inlineAssembly = false;
			return;
		}
		if (inlineAssembly && LINE_MARKER.test(comment.text)) return;
		diagnostics.error("unsupported-directive", line, inlineAssembly ? "a comment has no translation; remove it from the `asm` statement" : `comment \`${comment.text}\` has no translation; the profile compiles with -fno-verbose-asm`, comment.column);
	};
	input.forEach((text, line) => {
		lineLocations[line] = locations.current;
		if (inlineAssembly) diagnostics.markInlineAssembly(line, text);
		const unreadable = unreadableCharacter(text);
		if (unreadable) {
			const codePoint = `U+${unreadable.codePoint.toString(16).toUpperCase().padStart(4, "0")}`;
			diagnostics.error("unreadable-line", line, `control character or line break ${codePoint} inside the line, which GCC never writes; nothing on the line is read`, unreadable.column);
			return;
		}
		const lexed = lexLine(text);
		if (lexed.kind === "blank") return;
		if (lexed.kind === "comment") {
			onComment(lexed.text, line);
			return;
		}
		if (lexed.trailingComment !== null) diagnostics.error("unsupported-directive", line, inlineAssembly ? "a comment after a statement has no translation; remove it from the `asm` statement" : "a comment after a statement has no translation; the profile compiles with -fno-verbose-asm", lexed.trailingComment);
		if (lexed.statements.length > 1 || lexed.separators.length > 0) {
			const second = lexed.statements[1];
			diagnostics.error("unsupported-directive", line, inlineAssembly ? "several statements on one line have no translation; put each on a line of its own" : "several statements on one line have no translation", lexed.separators[0] ?? (second ? statementColumn(second) : void 0));
		}
		for (const statement of lexed.statements) onStatement(statement, line);
	});
	settleCodeAlignment(false);
	return {
		statements: statements.filter((statement) => statement !== null),
		lineLocations,
		labels,
		globals,
		weak,
		locals,
		commons,
		aliases,
		uniqueObjects,
		references,
		mentions,
		bareRegisters,
		rejectedRegisters,
		constructors,
		sectionAlignment,
		idents
	};
}
function statementColumn(statement) {
	return "name" in statement ? statement.name.column : statement.body.column;
}
/** A data value: an integer that fits the width, a symbol, or a symbol plus or minus an integer. */
function readDataValue(arg, bits) {
	const text = arg.text;
	const integer = /^(-?)\s*([0-9][A-Za-z0-9_]*)$/.exec(text);
	if (integer) {
		const magnitude = parseInteger(integer[2]);
		if (magnitude === null) return {
			code: "unsupported-operand",
			problem: `\`${text}\` is not an integer the translator reads`
		};
		const value = integer[1] ? -magnitude : magnitude;
		const min = -(1n << BigInt(bits - 1));
		const max = (1n << BigInt(bits)) - 1n;
		if (value < min || value > max) return {
			code: "unsupported-operand",
			problem: `\`${text}\` does not fit in ${bits / 8} byte${bits === 8 ? "" : "s"}`
		};
		return {
			kind: "integer",
			text: `${integer[1]}${integer[2]}`
		};
	}
	const symbol = /^([A-Za-z_.$][A-Za-z0-9_.$]*)(?:\s*([+-])\s*([0-9][A-Za-z0-9_]*))?$/.exec(text);
	if (symbol) {
		const problem = symbolNameProblem(symbol[1]);
		if (problem) return {
			code: "unsupported-symbol",
			problem
		};
		if (symbol[3] !== void 0 && parseInteger(symbol[3]) === null) return {
			code: "unsupported-operand",
			problem: `\`${symbol[3]}\` is not an integer the translator reads`
		};
		return {
			kind: "symbol",
			symbol: {
				name: symbol[1],
				column: arg.column
			},
			addend: symbol[2] ? `${symbol[2]}${symbol[3]}` : ""
		};
	}
	return {
		code: "unsupported-operand",
		problem: `\`${text}\` is an expression beyond an integer, a symbol, or a symbol plus or minus an integer`
	};
}
//#endregion
//#region src/compiler-output/diagnostics.ts
/** How much of an inline-assembly line an error quotes. */
const QUOTED_LENGTH = 60;
/** The characters a quoted line spells as escapes, since the lexer reads none of them. */
const UNPRINTABLE = new RegExp(UNREADABLE_CHARACTER.source, "g");
/**
* Collects every Diagnostic of one translation. Nothing stops at the first problem: a translation
* reports all of them, sorted by input line, and any error means no output.
*/
var DiagnosticCollector = class {
	entries = [];
	/** The input lines inside `#APP` blocks, with their text as an error quotes it. */
	inlineAssembly = /* @__PURE__ */ new Map();
	/** `locationAt` gives the compiler location in effect at an input line. */
	constructor(locationAt) {
		this.locationAt = locationAt;
	}
	/**
	* Marks an input line as inline assembly, before anything on it is read: every error reported
	* on it from then on, by any pass, has the code `inline-assembly` and quotes the line, which
	* the program's author wrote in an `asm` statement rather than the compiler.
	*/
	markInlineAssembly(inputLine, text) {
		const shown = text.trim().replace(/\t/g, " ").replace(UNPRINTABLE, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
		this.inlineAssembly.set(inputLine, shown.length > QUOTED_LENGTH ? `${shown.slice(0, QUOTED_LENGTH)}…` : shown);
	}
	error(code, inputLine, message, column) {
		const quoted = this.inlineAssembly.get(inputLine);
		if (quoted === void 0) this.add("error", code, inputLine, message, column);
		else this.add("error", "inline-assembly", inputLine, `inline assembly \`${quoted}\`: ${message}`, column);
	}
	warning(code, inputLine, message, column, location) {
		this.add("warning", code, inputLine, message, column, location);
	}
	get hasErrors() {
		return this.entries.some((entry) => entry.severity === "error");
	}
	/** Sorted by input line, keeping the order they were found in within a line. */
	sorted() {
		return this.entries.map((entry, order) => ({
			entry,
			order
		})).sort((left, right) => left.entry.inputLine - right.entry.inputLine || left.order - right.order).map(({ entry }) => entry);
	}
	add(severity, code, inputLine, message, column, location) {
		this.entries.push({
			severity,
			code,
			message,
			inputLine,
			...column === void 0 ? {} : { column },
			location: location === void 0 ? this.locationAt(inputLine) : location
		});
	}
};
//#endregion
//#region src/compiler-output/emit.ts
/**
* The second pass: checks that need the whole unit (definitions, aliases, bindings, references and
* register-named symbols) and decides how every name is spelled and which are external.
*/
function resolve(analysis, diagnostics) {
	const firstDefinition = /* @__PURE__ */ new Map();
	const kept = /* @__PURE__ */ new Set();
	const dropped = /* @__PURE__ */ new Set();
	/** Defined in a section already reported as unsupported: nothing more is said about them. */
	const rejected = /* @__PURE__ */ new Set();
	for (const label of analysis.labels) {
		if (firstDefinition.has(label.name)) {
			diagnostics.error("unsupported-symbol", label.line, `\`${label.name}\` is defined twice`, label.column);
			continue;
		}
		firstDefinition.set(label.name, label);
		if (label.fate === "kept") kept.add(label.name);
		else if (label.fate === "dropped") dropped.add(label.name);
		else rejected.add(label.name);
	}
	const locals = new Set(analysis.locals.keys());
	const weak = new Set(analysis.weak.keys());
	const global = new Set(analysis.globals.keys());
	const localCommons = /* @__PURE__ */ new Set();
	const globalCommons = /* @__PURE__ */ new Set();
	const alignment = new Map(analysis.sectionAlignment);
	for (const common of analysis.commons) {
		if (firstDefinition.has(common.name) || localCommons.has(common.name) || globalCommons.has(common.name)) {
			diagnostics.error("unsupported-symbol", common.line, `\`${common.name}\` is defined twice`, common.column);
			continue;
		}
		if (locals.has(common.name)) {
			localCommons.add(common.name);
			alignment.set(".bss", Math.max(alignment.get(".bss") ?? 1, common.alignment));
		} else globalCommons.add(common.name);
		if (weak.has(common.name) || global.has(common.name) && !locals.has(common.name)) {
			const binding = weak.has(common.name) ? ".weak" : ".globl";
			diagnostics.error("unsupported-symbol", common.line, `common symbol \`${common.name}\` is also declared \`${binding}\`, which has no translation`, common.column);
		}
	}
	const aliasTargets = /* @__PURE__ */ new Map();
	for (const entry of analysis.aliases) {
		const { alias } = entry;
		if (firstDefinition.has(alias.name) || localCommons.has(alias.name) || globalCommons.has(alias.name) || aliasTargets.has(alias.name)) {
			diagnostics.error("unsupported-symbol", alias.line, `\`${alias.name}\` is defined twice`, alias.column);
			continue;
		}
		aliasTargets.set(alias.name, entry);
	}
	const aliasesByLabel = /* @__PURE__ */ new Map();
	const aliases = /* @__PURE__ */ new Set();
	for (const entry of analysis.aliases) {
		const { alias, target } = entry;
		if (aliasTargets.get(alias.name) !== entry) continue;
		const seen = new Set([alias.name]);
		let root = target.name;
		let offset = entry.offset;
		while (aliasTargets.has(root) && !seen.has(root)) {
			seen.add(root);
			offset += aliasTargets.get(root).offset;
			root = aliasTargets.get(root).target.name;
		}
		if (!kept.has(root)) {
			if (!rejected.has(root)) diagnostics.error("unsupported-symbol", alias.line, `\`.set ${alias.name}, ${target.name}\` is not an alias of a label in this output`, target.column);
			continue;
		}
		aliases.add(alias.name);
		const list = aliasesByLabel.get(root) ?? [];
		list.push({
			...alias,
			offset
		});
		aliasesByLabel.set(root, list);
	}
	const defined = new Set([
		...kept,
		...aliases,
		...localCommons
	]);
	for (const name of locals) {
		if (!global.has(name) && !weak.has(name)) continue;
		const use = (analysis.globals.get(name) ?? analysis.weak.get(name))[0];
		diagnostics.error("unsupported-symbol", use.line, `\`${name}\` is declared both \`.local\` and global or weak`, use.column);
	}
	for (const use of analysis.uniqueObjects) if (!weak.has(use.name)) diagnostics.error("unsupported-symbol", use.line, `\`${use.name}\` is \`@gnu_unique_object\` without \`.weak\`, which has no translation`, use.column);
	for (const [name, uses] of [...analysis.globals, ...analysis.weak]) {
		const use = uses[0];
		if (rejected.has(name)) continue;
		if (isLocalLabel(name)) diagnostics.error("unsupported-symbol", use.line, `\`${name}\` is an assembler-local label declared global or weak`, use.column);
		else if (dropped.has(name) && !defined.has(name)) diagnostics.error("unsupported-symbol", use.line, `\`${name}\` is defined only where the translation drops it`, use.column);
	}
	for (const [name, use] of analysis.references) {
		if (defined.has(name) || globalCommons.has(name) || rejected.has(name)) continue;
		if (dropped.has(name)) diagnostics.error("unsupported-symbol", use.line, `\`${name}\` is a label the translation drops`, use.column);
		else if (isLocalLabel(name)) diagnostics.error("unsupported-symbol", use.line, `local label \`${name}\` is never defined`, use.column);
	}
	const ambiguous = (use) => diagnostics.error("ambiguous-register-name", use.line, `\`${use.name}\` alone reads as a register, but this unit also has a symbol \`${use.name}\`; GCC's Intel syntax cannot tell them apart`, use.column);
	for (const use of analysis.bareRegisters) if (analysis.mentions.has(use.name)) ambiguous(use);
	for (const { use, problem } of analysis.rejectedRegisters) if (analysis.mentions.has(use.name)) ambiguous(use);
	else diagnostics.error(problem.code, use.line, problem.message, problem.column);
	const externs = [];
	for (const name of analysis.mentions.keys()) {
		const referenced = analysis.references.has(name);
		if (!referenced && !global.has(name) && !weak.has(name)) continue;
		if (defined.has(name) || globalCommons.has(name) || isLocalLabel(name) || dropped.has(name) || rejected.has(name)) continue;
		externs.push({
			name,
			weak: weak.has(name),
			referenced
		});
	}
	return {
		names: new NameMap(new Set([...analysis.mentions.keys(), ...kept])),
		defined,
		localCommons,
		globalCommons,
		weak,
		global,
		aliasesByLabel,
		externs,
		alignment
	};
}
const INDENT = "    ";
/**
* The third pass: the output lines, header first, each statement line carrying its input line and
* every synthesized line the input line that required it.
*/
function emit(analysis, resolution) {
	const { names } = resolution;
	const body = [];
	const declared = /* @__PURE__ */ new Set();
	const definedOrder = [];
	let current = ".text";
	const push = (text, inputLine, options = {}) => {
		body.push({
			text: options.label ? text : `${INDENT}${text}`,
			inputLine,
			synthesized: options.synthesized ?? false,
			location: options.location ?? null
		});
	};
	const enter = (family, inputLine, synthesized) => {
		let attributes = "";
		if (!declared.has(family)) {
			declared.add(family);
			const needed = resolution.alignment.get(family) ?? 1;
			if (needed > NASM_DEFAULT_ALIGNMENT[family]) attributes = ` align=${needed}`;
		}
		push(`section ${family}${attributes}`, inputLine, { synthesized });
		current = family;
	};
	const value = (data) => data.kind === "integer" ? data.text : `${names.emit(data.symbol.name)}${data.addend}`;
	const emitStatement = (statement) => {
		switch (statement.kind) {
			case "section":
				enter(statement.family, statement.line, false);
				return;
			case "label": {
				const name = statement.symbol.name;
				push(`${names.emit(name)}:`, statement.line, { label: true });
				definedOrder.push(name);
				for (const alias of resolution.aliasesByLabel.get(name) ?? []) {
					const offset = alias.offset < 0n ? `-${-alias.offset}` : `+${alias.offset}`;
					push(alias.offset === 0n ? `${names.emit(alias.name)}:` : `${names.emit(alias.name)} equ ${names.emit(name)}${offset}`, alias.line, { label: true });
					definedOrder.push(alias.name);
				}
				return;
			}
			case "binding": {
				const name = statement.symbol.name;
				if (!resolution.defined.has(name)) return;
				push(`global ${names.emit(name)}${resolution.weak.has(name) ? ":weak" : ""}`, statement.line);
				return;
			}
			case "common": {
				const name = statement.symbol.name;
				if (!resolution.localCommons.has(name)) {
					push(`common ${names.emit(name)} ${statement.size}:${statement.alignment}`, statement.line);
					return;
				}
				const previous = current;
				if (previous !== ".bss") enter(".bss", statement.line, true);
				push(`alignb ${statement.alignment}`, statement.line, { synthesized: true });
				push(`${names.emit(name)}: resb ${statement.size}`, statement.line, { label: true });
				if (previous !== ".bss") enter(previous, statement.line, true);
				return;
			}
			case "align":
				push(statement.family === ".bss" ? `alignb ${statement.bytes}` : statement.fill === null ? `align ${statement.bytes}` : `align ${statement.bytes}, db ${statement.fill}`, statement.line);
				return;
			case "data":
				push(`${statement.directive} ${statement.values.map(value).join(", ")}`, statement.line);
				return;
			case "zero":
				push(statement.family === ".bss" ? `resb ${statement.count}` : `times ${statement.count} db 0`, statement.line);
				return;
			case "string":
				push(`db ${statement.strings.map((bytes) => `${encodeNasmString(bytes)}${statement.terminated ? ", 0" : ""}`).join(", ")}`, statement.line);
				return;
			case "instruction": {
				const { prefix, mnemonic, operands } = statement.instruction;
				const rendered = operands.map((operand) => renderOperand(operand, (name) => names.emit(name)));
				push(`${prefix ? `${prefix} ` : ""}${mnemonic}${rendered.length ? ` ${rendered.join(", ")}` : ""}`, statement.line, { location: statement.location });
				return;
			}
		}
	};
	for (const statement of analysis.statements) emitStatement(statement);
	const externNames = resolution.externs.map((extern) => names.emit(extern.name));
	const header = [];
	header.push("default rel");
	if (names.escapes) header.push("[dollarhex off]");
	resolution.externs.forEach((extern, index) => header.push(`extern ${externNames[index]}${extern.weak ? ":weak" : ""}`));
	for (const [original, spelling] of names.entries()) {
		const assembled = spelling.replace(/^\$/, "");
		if (assembled !== original) header.push(`; compiler-symbol ${assembled} ${original}`);
	}
	const lines = [...header.map((text) => ({
		text: `${INDENT}${text}`,
		inputLine: null,
		synthesized: true,
		location: null
	})), ...body];
	const symbol = (name) => ({
		name,
		nasmName: names.nasmName(name)
	});
	return {
		lines,
		symbols: {
			defined: definedOrder.filter((name) => resolution.global.has(name) || resolution.weak.has(name)).map((name) => ({
				...symbol(name),
				binding: resolution.weak.has(name) ? "weak" : "global"
			})),
			common: analysis.commons.filter((common) => resolution.globalCommons.has(common.name)).map((common) => symbol(common.name)),
			external: resolution.externs.filter((extern) => extern.referenced).map((extern) => ({
				...symbol(extern.name),
				weak: extern.weak
			})),
			constructors: analysis.constructors.map((constructor) => symbol(constructor.name))
		}
	};
}
//#endregion
//#region src/compiler-output/translate.ts
/**
* Translates one compiler output, as lines of text, into NASM 3.00 source for one ELF64 object.
* Throws only for an unknown profile id; everything about the input is a Diagnostic, and any error
* means no output.
*/
function translateCompilerOutput(input, options) {
	const { profile, rules } = resolveProfile(options?.profile);
	return translateWithRules(input, profile, rules);
}
/** {@link translateCompilerOutput} with the rules spelled out, so a pending rule can be tried. */
function translateWithRules(input, profile, rules) {
	const lineLocations = [];
	const diagnostics = new DiagnosticCollector((line) => lineLocations[line] ?? null);
	const analysis = analyze(input, rules, diagnostics, lineLocations);
	checkCompiler(analysis, profile, diagnostics);
	const resolution = resolve(analysis, diagnostics);
	if (diagnostics.hasErrors) return {
		ok: false,
		diagnostics: diagnostics.sorted()
	};
	const { lines, symbols } = emit(analysis, resolution);
	return {
		ok: true,
		text: `${lines.map((line) => line.text).join("\n")}\n`,
		lines,
		symbols,
		diagnostics: diagnostics.sorted()
	};
}
/**
* GCC names itself in `.ident`, `GCC: (pkgversion) 14.2.0`. Anything else, or nothing, is a
* warning that the output comes from a compiler the profile was not verified on.
*/
function checkCompiler(analysis, profile, diagnostics) {
	const { name, version } = profile.compiler;
	const expected = `${name} ${version}`;
	if (analysis.idents.length === 0) {
		diagnostics.warning("unverified-compiler", 0, `No \`.ident\` names the compiler; profile ${profile.id} is verified only on ${expected} output`, void 0, null);
		return;
	}
	const pattern = new RegExp(`^${name}: (?:\\(.*\\) )?${version.replace(".", "\\.")}\\.\\d+(?:\\s|$)`);
	for (const ident of analysis.idents) {
		if (ident.text !== null && pattern.test(ident.text)) continue;
		const named = ident.text === null ? "an unreadable compiler" : `"${ident.text}"`;
		diagnostics.warning("unverified-compiler", ident.line, `\`.ident\` names ${named}; profile ${profile.id} is verified only on ${expected} output`, ident.column, null);
	}
}
//#endregion
export { GCC_INTEL_V1, translateCompilerOutput };

//# sourceMappingURL=compiler-output.mjs.map