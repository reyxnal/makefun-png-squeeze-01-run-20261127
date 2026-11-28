# makefun-png-squeeze-entry

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/reyxnal/makefun-png-squeeze-01-run-20261127/rank.svg)](https://make.fun)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/reyxnal/makefun-png-squeeze-01-run-20261127/reward.svg)](https://make.fun)

A lossless PNG re-encoder for the make.fun png-squeeze contest. `main.ts`
decodes each screenshot to RGBA, picks the best lossless colour reduction
(palette, grey, grey+alpha, RGB, or RGBA), screens several row-filter
strategies, then re-encodes the winning filtered stream with an
optimal-parsing DEFLATE: hash-chain match finding, dynamic-programming
parse under an iterated Huffman cost model, block splitting, and one
filter-refinement round against the literal-cost model. The smallest
resulting file wins; every work budget is a fixed count, so two runs write
identical bytes.

Run the harness entry with:

```sh
node main.ts
```

It reads `image.png` from `MAKEFUN_INPUT_DIR` (default `/input`) and
writes the squeezed PNG to `MAKEFUN_OUTPUT_DIR` (default `/output`).
