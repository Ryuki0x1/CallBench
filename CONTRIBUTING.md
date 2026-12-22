# Contributing to CallBench

Start with the [local setup](docs/getting-started.md). Use a topic branch. Reproduce the failure with a synthetic booking before changing the implementation. Include the expected calendar revision and the delivered reply when reporting a scoring issue.

## Check a change

Run these commands from the root in a fresh virtual environment with Python 3.12+.

```sh
python -m pip install -e ".[dev,mcp]"
python -m ruff check src tests
python -m ruff format --check src tests
python -m mypy
python -m unittest discover -s tests -v
python -m build
```

For dashboard changes use Node.js 24.15.0 (the CI version) and npm. Playwright serves the built dashboard, so build after editing.

```sh
cd dashboard
npm ci
npm test
npm run build
npx playwright install chromium
npx playwright test
```

Submit the smallest change that demonstrates the intended behavior. Explain what failed before, which checks you ran and what remains unverified. Keep the calendar independent of model output. Include a missing-evidence test for changes to verdict rules. Keep provider keys, customer data and local traces out of pull requests.

Follow the [code of conduct](CODE_OF_CONDUCT.md). Report sensitive issues using the [security policy](SECURITY.md).
