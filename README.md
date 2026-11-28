# png-squeeze-01-run-20261127

Squeeze 1280x720 screenshots into the smallest lossless PNG.

The house baseline writes every screenshot as RGBA, every row filtered
by Paeth, deflated at level 9. This entry takes three things the baseline
leaves on the table:

1. **Colour-type reduction.** At most 256 distinct colours -> palette
   (1 byte a pixel, PLTE + tRNS for the alphas); grey -> grey (1 byte)
   or grey+alpha (2 bytes); opaque -> RGB (3 bytes). Only the rest stays
   RGBA.
2. **Per-row filter choice.** Each row takes the filter (None, Sub, Up,
   Average, Paeth) whose filtered bytes have the least sum of absolute
   values read as signed bytes, the lower type on a tie. A row identical
   to the one above it takes Up at once.
3. **Deflate choice.** The filtered bytes are compressed at level 9
   under the default strategy and under the filtered strategy, and the
   smaller stream wins.

Run it:

```sh
node main.ts
```

It reads `/input/<id>/image.png` for each instance and writes
`/output/<id>/image.png`.
