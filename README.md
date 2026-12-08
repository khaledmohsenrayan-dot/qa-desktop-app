# QA Workspace — Windows desktop QA app

Electron + TypeScript desktop app that runs website and e-commerce QA on the operator's computer
with a local Playwright browser. It uses the Claude API for visual review and second-pass analysis,
compares the site with an approved Figma file, exports a Word report, and posts reviewed notes to Figma.
There is no hosted backend, app account or run history: one *current run* is kept in a private local folder until you clear it.

Reference files (kept unchanged at the repo root and bundled with the app):

| File | Role |
|---|---|
| `Website_and_Ecommerce_QA_Script.txt` | Runtime QA instructions. It is loaded at run time, checked for its required sections, SHA-256 hashed into every run and report, and sent in full as the model's trusted instructions. |
| `QA_Workspace_Design.html` | UI reference for the layout of the three screens. |
| `CLAUDE_CODE_BUILD_SPEC.md` | Implementation spec. |
| `START_HERE.md` | Setup and acceptance checklist for teammates. |

## Get the Windows installer

The installer is built by GitHub Actions on `windows-latest` (`.github/workflows/build-windows.yml`) on every push and on manual dispatch:

1. Open **Actions → Build Windows installer** and choose the latest green run.
2. Download the **QA-Workspace-Windows-Installer** artifact (`QA-Workspace-Setup-<version>.exe`).
3. The installer is **unsigned**, so Windows SmartScreen will show a warning. Code signing needs your organization's certificate. See *Remaining work* below.

The installer includes Chromium (Playwright build), so recipients need no Node.js, Claude Code or extra downloads.
If the browser runtime is ever missing, **Settings → Browser runtime → Install browser runtime** downloads it, and errors explain what to do.

## Developer commands

Requires Node.js 22 LTS and npm. Dependencies are pinned exactly in `package.json` and locked in `package-lock.json`.

```bash
npm ci                         # install pinned dependencies
npx playwright install chromium
npm run typecheck              # TypeScript strict check
npm test                       # unit + integration tests (real Playwright runs against fixtures)
npm run test:e2e               # builds, then drives the real Electron UI end to end (Linux: xvfb-run -a npm run test:e2e)
npm run dev                    # build + launch the app
npm run dev:fixtures           # launch in the labelled Development fixtures mode
npm run fixture:serve          # serve only the fixture storefront at http://127.0.0.1:4173
npm run browsers:bundle        # download Chromium into build/ms-playwright (bundled by the installer)
npm run dist:win               # build the NSIS installer (on Windows)
```

## Using the app

1. **Settings → Claude**: paste a project API key from your team's Claude Console, click **Test connection** and choose a vision-capable model (default `claude-opus-5-5`). The option to let the API retry a declined request on a fallback model is on by default (server-side refusal fallback, beta).
2. **Settings → Figma**: paste your personal access token (scopes `file_content:read`, `file_comments:write`, `file_comments:read`), set a designated test file URL and click **Test connection**.
3. **Start QA**: enter the preview URL, the approved Figma URL (or tick *No approved design available*), and choose **All scope** or **Specific scope** (for example `Homepage`, `Homepage → Product → Cart`, `Header and Navigation on desktop and mobile`, or direct URLs). Optional setup accepts extra entry URLs, a promotion fixture, market notes and *preview requires sign-in*. With sign-in, a separate isolated browser window opens so you can sign in yourself; the run continues when you click **I have signed in — continue**.
4. Watch the stages (Discover → Test → Compare → Verify → Report) with live counts. **Cancel** keeps the partial coverage and the run can still be exported.
5. **Review QA Results**: each audited frame shows the approved Figma frame (left) and the website capture (right) with numbered pins. A frame without findings shows that too. You can correct the frame match, filter by category, severity, page and viewport, edit notes and reproduction steps (with status and severity), and open the journey checklist. Export and posting are blocked while edits are unsaved.
6. **Download Report** produces a `.docx` that follows Section 31 of the script: executive summary, journey checklist, coverage matrix, route checks, measurements, defect summary, one full write-up per issue with screenshot crops, Figma discrepancies, content, UX/accessibility, needs-confirmation items, recommendations, passed checks, limitations, verdict and the completion gate.
7. **Add Notes on Figma**: the app validates frames and nodes with the Figma API, shows the file, frame, frame-relative pin and exact message for each candidate, then asks *Would you like to tag someone?* Native mentions are not verified, so **Yes** explains the fallback and the app posts without tagging. After posting, use **Open comment in Figma** to add the mention there. Posted, failed, skipped and needs-verification are shown per finding.

## How a run works

- **Discover**: in All Scope the app crawls navigation and internal links, reads `sitemap.xml`, follows redirects within the authorized origin, and caps product and collection templates at 3 fully audited representatives. The page budget is set in Settings. Remaining queue, sampling and omitted routes are recorded. In Specific Scope it resolves pages, journeys and URLs. A name it cannot find produces a clarification asking for the smallest missing detail.
- **Test** (Playwright, desktop 1440, tablet 768, mobile 375, plus an exploratory 320 px check):
  - Baseline checks for HTTP status, JavaScript errors, failed assets, horizontal overflow (measured in px), broken images, missing alt text, unlabelled controls, placeholder text and headings.
  - Keyboard tab order and visible focus.
  - Every toggle exercised open → close → reopen.
  - Header, nav and footer links clicked and checked against their destination, plus Browser Back.
  - Destination requests for every discovered link. External links are checked but their sites are not audited.
  - Customer journeys built from what was discovered: navigation → collection → product, homepage → product, search → result → Back, the no-results empty state, non-default variant + quantity 2 → cart (checking line, variant, quantity, total and persistence), sold-out variant, quantity edit, invalid and valid promotion, free-shipping threshold below, crossing and losing eligibility, checkout handoff (stops at the boundary), removal → empty cart, currency switch, and mobile menu → navigate → Back.
  - **Safari engine and phones:** tablet runs use the iPad Mini profile and mobile runs the iPhone X profile (screen density, touch, mobile browser identity). The installer bundles WebKit, Safari's engine. The homepage is audited again in WebKit at desktop and phone size, and the critical journeys, including the phone menu, repeat in WebKit. This is emulation, not Apple's Safari on a real iPhone; the report says so. If WebKit is missing, Safari is reported as *NOT TESTED — Tool/Environment Limitation*.
  - **Pop-ups** (cookie walls, sign-up modals) are closed after every page load, preferring *Reject / Close / Not now* over *Accept*. The robot checks that the pop-up really went away. If its buttons can't be tapped (for example pushed off-screen on a phone), that is reported as a finding.
- **Compare**: frames are matched by name and width. A match is only *verified* when the frame's width fits the viewport and enough of the text that is **unique to that frame** appears on the page; shared header and footer text doesn't count. Where no frame exists for a width (for example tablet), the match stays pending and responsive checks apply without pixel-perfect rules.
  - **Measured by the robot** (CSS px, with expected, rendered and difference values): font size and weight, text colour, button background colour and corner radius, button height, horizontal position (padding and alignment), vertical gaps, image size, proportions and corner radius, and approved copy.
  - **Claude visual review** covers the whole page in aligned slices of about 1.5 screens (up to 6 per page). Each website slice is paired with the matching part of the design using shared text anchors. Visual-only observations are capped at *Needs Confirmation*.
- **Verify**: confirmed findings are re-tested (Section 29) and any that do not reproduce are downgraded. Then Claude:
  - reviews each audited page's text and screenshot for spelling, grammar and labels (Section 14). A quote that doesn't appear exactly on the page is rejected. Usability observations are recorded as *Recommendations* (Section 15).
  - writes the assessment and clearer impact and correction wording (facts, severity and status unchanged).
  - suggests duplicate findings, which you merge or keep separate in **Review QA Results**.
  - proposes extra checks, which are validated before they run.

## Mix mode: robot first, Claude when the robot gets stuck

The robot runs every check it has a recipe for. Claude operates the browser only when:

1. **A journey gets stuck**, for example an unusual product page where the robot can't find the size picker or add button. Claude completes the same goal one action at a time.
2. **A feature has no robot recipe**: sort menus, filters, carousels, quick-add and size guides found during All Scope discovery.
3. **A pop-up can't be closed** by the robot.
4. **Frame names don't match** the pages. Claude suggests a frame and the robot verifies it.
5. **Scope wording is unclear**, for example "Our story". Claude maps it to real links on the site, and the report says how it was interpreted.

Every Claude action is checked before it runs:
- no purchases, checkout, form submission or account actions
- no personal data typed
- no leaving the site
- a step budget per task

After Claude says it's done, the **app verifies the outcome itself**, for example by reading the cart page for the product, size and quantity. Only a verified outcome is a PASS; Claude's claim alone is *Needs Confirmation*. Without a Claude key these items are reported as *BLOCKED* or *NOT TESTED* with the reason, and the rest of the run is unchanged.
- **Report**: the verdict and completion gate follow Sections 30–31.

## Safety and credentials

- Target pages run only in Playwright's separate browser process. The Electron renderer is sandboxed with `contextIsolation`, no Node integration, a strict CSP and a narrow preload API. It never loads site content, and navigation and new windows are blocked.
- API keys and tokens are stored with Electron `safeStorage` (Windows DPAPI). A *session only* option is offered, and session-only storage is forced when OS encryption is unavailable. Keys are never written to the repository, logs, evidence or model prompts, and error messages are redacted.
- Private preview query parameters are kept for navigation inside the run but redacted (`•••`) in every user-facing URL, the report and model input.
- Non-GET document navigations and `/checkout`, `/payment` and `/order` navigations are blocked in the browser context. The run stops at the authorized boundary and reports *Not Fully Tested — Requires Authorization*.
- Figma posting is separate from the QA runner. It needs explicit batch confirmation, has a one-at-a-time lock, and never re-sends after an ambiguous failure without first finding or ruling out the earlier comment through a marker. If that cannot be resolved, a person has to verify it in Figma.

## Development fixtures mode

`npm run dev:fixtures` (or **Settings → Developer**) starts a controlled storefront and stubbed Claude and Figma APIs (`fixtures/`), and labels every screen and report as a fixture run. The real SDK and HTTP clients talk to the stubs.

The storefront has these deliberate defects:

- broken "returns policy" accordion
- 404 footer link
- promo strip that overflows at 375 px
- product image without alt text
- "shiping" typo against the approved design
- hero subtitle at 16 px against 18 px in Figma

For the mix mode and the new checks it also has:
- a cookie banner (its buttons end up off-screen on phones because of the overflow defect)
- a lookbook pop-up only Claude can close
- an unusual product page (`/products/odd-socks`)
- a sort menu
- a "comfrot" typo
- a CTA colour and an image corner radius that differ from Figma

One defect was **found rather than planted**. In the Safari engine, the first click on "Add to cart" right after typing a quantity is ignored, because the shop rewrites the button's label mid-click. Chrome's engine is unaffected. The WebKit test records it as a cross-browser defect.

It also has working behaviors for the journeys to verify: variants, a sold-out size, cart, promo `SAVE10`, a $50 free-shipping threshold, CAD/USD switching, search, a mobile menu and a sitemap-only page.

To regenerate the Figma fixture, run `node scripts/render-design-fixtures.mjs`.
