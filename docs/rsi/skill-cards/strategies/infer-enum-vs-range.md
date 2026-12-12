# Numeric enum vs small-range trap

Chi-square against uniform over every grid cell in [lo,hi] (gaps = zero
cells) separates sparse code enums ([8507,8532], [6,12,24,36]) from
contiguous range columns (rating 1-5, delta -3..3). Structural rescues:
arithmetic progression step>=2, large-magnitude near-contiguous codes.
Guard *_id columns: zipf fan-out mimics a weighted sparse enum.
enumWeights from frequencies only when uniform is rejected.
