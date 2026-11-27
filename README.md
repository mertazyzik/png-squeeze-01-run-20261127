# png-squeeze-01-run-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/mertazyzik/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/mertazyzik/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG re-encoder that squeezes 1280×720 RGBA screenshots into as
few bytes as possible: every pixel's R, G, B and A decode exactly, including
the colour of fully transparent pixels. One run answers a whole set of 8 in
about 43 seconds, well inside the 60-second wall, and is byte-for-byte
deterministic across runs (verified: three runs, identical hashes, on Node
22 and Node 24).

## How it works

`main.ts` is a single self-contained program (Node 22+, no dependencies,
nothing installed). Per image:

1. **Decode** the input PNG to RGBA with its own decoder (unfilter +
   inflate); the input is a stored colour-type-6 PNG, but the decoder
   handles every filter and colour type the contest reads.
2. **Analyse**: opaque? grey (R == G == B everywhere)? how many distinct
   colours?
3. **Try every legal colour form** that holds the image exactly:
   - palette (type 3) when there are at most 256 distinct RGBA colours, in
     two orders (by count, by luminance; transparent entries first so the
     tRNS chunk stays short);
   - grey (type 0) / grey+alpha (type 4) for grey images, RGB (type 2) /
     RGBA (type 6) otherwise; with a single fully-transparent value and no
     other semi-transparent pixel, type 0/2 plus a tRNS key instead of an
     alpha channel.
4. **Filter search**: per row, None, the minimum-sum-of-|signed-byte|
   adaptive choice, the fewest-distinct-byte-pairs adaptive choice, and
   brute force (each of the five filters compressed by zlib after the 32 KiB
   written before it); screened with zlib level 6, the smallest whole file
   wins (IDAT plus PLTE/tRNS chunk overhead included).
5. **Compress the winner three ways and keep the smallest**: zlib level 9
   (default strategy), zlib level 9 (filtered strategy), and an
   optimal-parse DEFLATE written for this entry (hash-chain longest matches
   with the cheapest distance per length, a shortest-path parse, iterated
   Huffman lengths, dynamic-Huffman blocks). The optimal parse wins on
   most images; zlib 9 wins on the rest.
6. Write one IDAT with only IHDR / PLTE / tRNS / IDAT / IEND chunks, bit
   depth 8, never interlaced.

## Measured results

On the kit's practice set (8 screenshots, 3.7 MB stored each):

| image | theme | bytes | vs stored | vs scale | points |
|---|---|---|---|---|---|
| i001 | flat | 12,353 | 0.3% | 0.91× | 725.4 |
| i002 | rich | 49,308 | 1.3% | 0.90× | 736.3 |
| i003 | alpha | 95,162 | 2.6% | 0.88× | 745.3 |
| i004 | grey | 100,347 | 2.7% | 0.91× | 728.0 |
| i005 | flat | 16,493 | 0.4% | 0.88× | 744.4 |
| i006 | rich | 157,678 | 4.3% | 0.85× | 766.0 |
| i007 | alpha | 60,198 | 1.6% | 0.94× | 709.0 |
| i008 | grey | 24,190 | 0.7% | 0.90× | 731.7 |

**Practice score 735,785 / 1,000,000** (mean 735.8 points), against the
house baseline fixed-paeth 1.0.0 at 420,399 on the same set. On a second
set drawn fresh from the kit's generator with a different seed, the kit's
own scorer gives **743,567**, all 8 instances exact and passed.

## Run it

```sh
node main.ts
```

`main.ts` reads every instance from `/input/<id>/image.png` (or
`$MAKEFUN_INPUT_DIR`) and writes `/output/<id>/image.png` (or
`$MAKEFUN_OUTPUT_DIR`), creating each output directory itself. Node 22 or
later, nothing to install, no network, no clock, no files outside
`/input`, `/output` and `/tmp`.

## Files

- `main.ts` — the whole program (decoder, colour-form search, filter
  search, zlib 9 + optimal-parse DEFLATE, PNG writer)
- `LICENSE` — MIT

---

<sub>Entered on [make.fun](https://make.fun/?ref=fhhc70yr&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
