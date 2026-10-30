# Historical public response fixture

`missing-source-endline.actual-response.json` is the byte-exact **rejected** public
response from Studio run `5ef35b5a-9879-4d9b-b41a-396b05f9c892`, invocation
`1-review-de6a4232-175e-4c21-91e3-b79c29ec25c0.response.txt`.
SHA-256: `31de51c9c7ffaedd7a709302b2a3fd0f3c289edb782f6189a80fdbe2c26f318c`.

It has four SOURCE references with startLine 31/74 (TimingMetrics) and 35/44
(RequestTiming), each missing endLine. Runtime validation rejected the first part;
no source part or whole-server approval resulted. Its APPROVED text is an
unaccepted model claim. Its summary also inaccurately calls every p99
sub-millisecond: its own quoted benchmark contains 1,389,200 ns (1.3892 ms).

Tests adapt the public shape to owned temporary source, synthetic gate artifacts
and the fake native executable. Those adaptations are not real AGY, server, or DB
evidence. No historical private reasoning/transcript fields are included or read.
The historical failed run, its pending call, and its deadline remain untouched.
