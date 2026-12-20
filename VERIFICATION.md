# Verification record · DevFix.AI V17

Base input was devfix-ai-v17 (3).zip with C3.1 edits. Dockerfile was restored from GitHub revision f58997d and adapted for demo assets. The project was built with Node 24 on Linux. The Windows launcher was authored for this release and needs a Windows machine for a native test.

Before repair the lockfile failed clean npm installation due to missing optional platform packages. The uploaded code produced 20 passing and 2 failing suites after dependency repair. Fixed the workflow timeout status, weak smoke assertions, conflicting snapshot reporting, forged success marker handling, provider trust boundaries and count consistency. The original tests are retained.

## Checks on the revised code

- npm ci --ignore-scripts --no-audit --no-fund installed 248 packages.
- npm run typecheck and npm run lint passed. Both run tsc --noEmit.
- npm run test:unit passed 17 suites. npm run test:integration passed 6 suites. npm test passed the combined 23 suites. Counts are suites, not individual assertions.
- npm run build produced dist/client and dist/server.js. Vite reports a large chunk warning.
- Production server smoke checks returned 200 for /, /api/health and /api/ready and 404 for /server.js.
- Automated Chromium sign-up, wrapped ZIP import, arithmetic correction, diff rendering and candidate ZIP download succeeded. No horizontal page overflow was measured at 390px and 1280px for the tested repository view.
- The Linux isolation modules were exercised separately with controlled fixtures. They reproduced failing addition and sorting baselines and passed 4 addition checks and 5 sorting checks on the corrected functions. One actual unittest failed on the original module and passed on the corrected copy. These are targeted fixtures, not measurements of arbitrary project accuracy.

## Limits

The browser workflow was tested with execution disabled. Live Gemini, local model generation and GitHub networking were not exercised. Automated transport tests use fixtures. No real GitHub branch or PR was created. Docker, native Windows, hosted deployment and system pytest were not validated. The software has not undergone an independent public-service security audit.
