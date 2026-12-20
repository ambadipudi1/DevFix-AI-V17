# DevFix.AI V17 · Python-first debugging workbench

## Start on Windows

1. Install Node.js 24 LTS with npm if you do not already have it.
2. Extract the entire ZIP into a short folder such as C:\DevFix. Keep Try-Calculator.zip compressed.
3. Open Start-DevFix.cmd. It installs the packages in package-lock.json on first run, builds the app and launches the production server on your computer. Keep that window open. If the browser does not open, visit http://127.0.0.1:3000.
4. Choose Sign In, then Register. Use a unique password for this local installation.
5. Open Repository Debugger, click Import ZIP, and select Try-Calculator.zip. In the description box enter “The add function should return the sum of two numbers.” Click Analyze Python project.
6. Inspect calc.py. The proposed diff changes subtraction to addition. Download the candidate ZIP. The original ZIP stays unchanged. Without an isolated runner, the correct status is unverified.

You can also paste a Python function into Workspace. Use the same description. Try a correctly implemented function as a negative control.

The launcher generates an ephemeral signing key, disables remote publication and listens on loopback. Restarting requires a new sign-in. User records persist on disk. Stop with Ctrl+C. The first install requires internet access. If upgrading an existing checkout, run npm ci again.

## Terminal setup

Run from the project root with Node 24 and npm. The locked dependencies do not require lifecycle scripts.

    npm ci --ignore-scripts --no-audit --no-fund
    npm run typecheck
    npm run lint
    npm test
    npm run build
    npm run local

Use npm run dev for development only. The lint script runs the TypeScript checker. Use npm run test:unit and npm run test:integration for separate suites. Tests use temporary fixtures and controlled doubles for model and GitHub calls. For isolated CI set DATABASE_PATH to a disposable path. Never point tests at a live user store.

## How a repair works

The Manager sends source to the Analyzer, Fixer, Tester and Reviewer. It tracks candidate hashes, failures, cancellation and a three-attempt ceiling. Ambiguous repairs can be withheld. Static validation and smoke execution alone cannot verify behavior.

The Python project view imports a ZIP or public github.com owner/repository URL. It records GitHub's default branch and commit, indexes Python symbols and imports, matches related tests, and runs the existing agent pipeline on up to five ranked modules. Limits include 80 indexed modules, 48 KB per analyzed file and a combined 450 KB analysis budget. It can collect multiple independent edits and export the filtered project ZIP, unified patch, individual proposed files and report. Folder structure is preserved. Exports omit excluded paths. Temporary candidates live in memory for up to 15 minutes, subject to eviction. Confirm the code before using any export.

The file explorer and existing non-Python workflows remain available. JavaScript, TypeScript, Java, C and C++ do not have equivalent repository verification. This build cannot resolve arbitrary cross-file logic or install project dependencies. Legacy predictive and Transformer Lab views are separate from repair verification. Demo telemetry and model demonstrations are not evidence of successful repair.

## Inference options

The default AST path is deterministic and requires no model, billing or API key. It is useful for supported defects but cannot infer every intended behavior.

For optional offline model assistance run a compatible llama.cpp chat server with a model you already have on the server's loopback address. Configure AI_PROVIDER=local and optionally LOCAL_MODEL_PORT and LOCAL_MODEL_NAME in a local .env file. The endpoint is /v1/chat/completions and must return JSON. The model and weights are not bundled. On an 8 GB laptop start with static analysis. A local model may consume considerable memory.

Gemini is an optional existing integration. Leave GEMINI_API_KEY blank for zero external inference cost. Source submission to Gemini requires explicit consent. If configured and consented, provider limits and charges may apply. Do not submit private credentials or proprietary projects without permission. Follow-up chat uses a static explanation without cloud consent.

## Opt-in isolated testing

For a dedicated Linux test machine with unprivileged user namespaces, bubblewrap, util-linux, /usr/bin/python3 and Node 24, run npm run test:isolation. This exercises actual Python fixtures. If the probe fails, keep DEVFIX_PYTHON_RUNNER empty. Never disable OS security protections to make it pass. When the probe passes, set DEVFIX_PYTHON_RUNNER=bubblewrap and restart the app.

The current trusted function checks cover a single Python function with an explicit two-number sum or ascending list sort requirement. Oracle comparisons happen in Node outside each restricted Python process. Other contracts remain unverified. Provide a precise description. A verified function is only verified for the tested examples.

Existing Python tests can also run on original and candidate copies. The runner selects unittest or system pytest when available. It does not install dependencies. Project output is untrusted and diagnostic, so a repository with discovered tests does not get automatic publication rights. The runner may not be supported in containers, Windows or hosted previews. Static mode is the default everywhere.

## GitHub review

Importing public source needs network access to api.github.com and codeload.github.com. Limits, unavailable commits and large projects can prevent import. Private import is outside this version.

Read-only use requires no GitHub token. Draft PR support is restricted to GitHub imports consisting of a single top-level Python module plus permitted documentation, no unexecuted suites, no manifests, and passing function evidence. The server operator must independently configure DEVFIX_PR_OWNER_ID with the authenticated DevFix account ID, DEVFIX_PR_REPOSITORY with the exact owner/name, and DEVFIX_PR_TOKEN with a narrowly scoped repository token. Use the normal production start command for this configuration. The convenience launcher disables PR writes. Never include a token in user prompts or browser code.

After a matching review and explicit confirmation, the server checks the base SHA, creates a tree and commit, adds a fresh devfix branch, then requests a draft PR. No main update, merge or force push. A partial GitHub failure can leave a branch. Check GitHub before retrying. For larger projects use manual patch review. The API flow has been checked with mock HTTP responses only.

## Hosting and data

For a persistent single-instance deployment build with npm run build, set NODE_ENV=production and a random JWT_SECRET of at least 32 characters, then run npm start. A local container alternative is docker compose up --build with JWT_SECRET set in your environment. Health endpoints are /api/health and /api/ready. Keep external deployment automation disabled unless separately authorized.

The JSON store contains sensitive source and authentication records. Persist and protect the data directory. A host with ephemeral disk may lose all data. This build is intended for a single locally managed instance. Do not expose the runner as a public shared service. Read SECURITY.md before enabling additional features.
