# makefun-rubiks-cube-solver

[![Rubik's Cube solver bounty](https://make.fun/badge/rubiks-cube-solver-01-run-20261206.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261206)
[![Rank](https://make.fun/badge/rubiks-cube-solver-01-run-20261206/bupznguyen/makefun-rubiks-cube-solver/rank.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261206)
[![Reward](https://make.fun/badge/rubiks-cube-solver-01-run-20261206/bupznguyen/makefun-rubiks-cube-solver/reward.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261206)

A fast Kociemba two-phase Rubik's Cube solver in a single TypeScript file. It reads a scrambled cube (54-letter facelet string) and returns a short solution in the half-turn metric, typically 19–22 moves for the 16–18 move scrambles of this bounty.

How it works: a cubie model with coordinates (corner/edge twist, flip, slice, corner/edge permutation, slice permutation), pruning tables computed at startup by BFS — including combined twist+flip and permutation+slice tables — and a two-phase IDA* search. Phase 1 reaches the subgroup G1; phase 2 solves inside G1. Several phase-1 solutions are enumerated, deduplicated by their G1 state, and each is finished in phase 2; deeper phase-1 rounds and the inverse cube are tried while the best solution is longer than 19 moves. All search budgets are node counts, never the wall clock, so two runs produce byte-identical output. No dependencies, no network, no randomness; every lookup table is built at startup, so the whole repository stays far under 1 MiB.

Built for the [Build the best Rubik's Cube solver, 6 December 2026](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206) bounty on make.fun.

## Run

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Reads `$MAKEFUN_INPUT_DIR/<id>/cube.txt` for each instance and writes `$MAKEFUN_OUTPUT_DIR/<id>/solution.txt` (moves separated by single spaces, e.g. `U' L' B R2 ...`).
