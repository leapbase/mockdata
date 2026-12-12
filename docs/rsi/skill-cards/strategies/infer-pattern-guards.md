# String pattern inference guards

Per-position class voting (fixed length) / run segmentation (variable
length), verified with compilePattern against all values. Guards that
matter: distinct-vs-pattern-space (kills wide enums and FK copies),
word-likeness (kills same-length words), enum > pattern, faker hint >
pattern, cross-table copy suppression, unique dropped when it exceeds
pattern space.
