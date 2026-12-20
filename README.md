# CallBench

A proposed release testing tool for teams building voice agents that change bookings.

A caller hears "You're all set for Friday." The booking system still says Thursday. CallBench should catch that discrepancy before a release, show exactly where it happened, and let an engineer rerun the same case against a fix.

**Status** · Planning only. All examples are synthetic. No benchmark results or implemented features are claimed.

## Planning documents

1. [Product brief](docs/product.md) covers the user, scope and walkthrough.
2. [Evaluation protocol](docs/evaluation.md) defines what counts as evidence, how to compare builds and when to withhold a verdict.
3. [Architecture](docs/architecture.md) describes the smallest local system, proposed contracts and voice extension.
4. [Delivery plan](docs/roadmap.md) gives each milestone a proof requirement and identifies the decisions still open.

Start with the failed booking. If a reviewer can explain the mistake from a single trace, the first milestone has done its job.
