# PNG Squeeze — smallest lossless PNG for 1280×720 screenshots

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/fadlisick/png-squeeze-01-entry/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/fadlisick/png-squeeze-01-entry/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG recompressor for 1280×720 screenshots: it reads each
screenshot, rewrites it as a PNG in as few bytes as it can, and every pixel —
red, green, blue and alpha, including fully transparent pixels — decodes back
exactly.

## How it works

- **Forms**: palette (by count and by luminance, transparent entries first),
  grey, grey+alpha, RGB, RGBA, or a tRNS key when one fully transparent value
  covers every transparent pixel.
- **Filters**: every row unfiltered, one fixed filter, or per-row minimum-sum,
  fewest-distinct-pairs, or brute force (each of the five filters weighed by
  zlib after the 32 KiB written before it). Each form/filter choice is weighed
  by zlib level 6, smallest wins.
- **Deflate**: a custom optimal-parsing deflate in pure TypeScript — hash-chain
  LZ77 matches (15-bit hash, chain 256), dynamic programming over the block
  with length-code-step lengths, two Huffman iterations, dynamic Huffman
  blocks with code-length RLE, fixed-block and stored-block fallbacks —
  hybrid with zlib level 9 (default and filtered strategies), smallest stream
  wins.
- Deterministic: no clock, no randomness, no network. Same input bytes always
  produce the same output bytes.

## Run it

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Reads `/input/<id>/image.png` (or `MAKEFUN_INPUT_DIR`) and writes
`/output/<id>/image.png` for every instance in the set, inside the 60 s wall
for a set of 8.

## Layout

- `main.ts` — the whole program: PNG decode, forms, filters, screen, custom
  deflate, PNG writer
- `README.md` — this file
- `LICENSE` — MIT

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
