[![make.fun competition](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/reyxnal/makefun-png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/reyxnal/makefun-png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

# PNG squeeze entry

A deterministic Node 22 program for the make.fun png-squeeze bounty. It reads
each 1280x720 RGBA screenshot, applies exact colour-type and palette
reductions where lossless, searches PNG row filters, and writes the smallest
valid PNG it finds with Node's built-in zlib.

Run as the grader does:

```sh
node main.ts
```

It reads `/input/<id>/image.png` and writes `/output/<id>/image.png`, creating
output directories as needed.
