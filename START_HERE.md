# Build your Claude-powered QA app

This kit is the handoff for building a downloadable Windows QA app. The finished app has three screens, runs QA on your computer, and calls the Claude API for analysis. There is no hosted backend, separate app account, or run history. Claude Code builds the app. Your teammates use the finished installer and do not need Claude Code or Claude Desktop.

## 1. Extract and open the project

1. Download the ZIP and select **Extract All** in Windows. Use a folder such as `Documents\QA-App`. Open the folder that contains this guide.
2. Open `QA_Workspace_Design.html` in a browser to review the original flow. Its data and progress are simulated. The updated requirements for **Review QA Results** and the journey checklist are in `CLAUDE_CODE_BUILD_SPEC.md`.
3. If you have not installed Claude Code, use the official [Claude Code installation guide](https://code.claude.com/docs/en/overview). On Windows PowerShell the documented native install command is:

   ```powershell
   irm https://claude.ai/install.ps1 | iex
   ```

   Open a new PowerShell window and run `claude --version`. Use Claude Code's own sign-in flow. If the installation guide lists dependencies for your Windows setup, install those first. The app build will also need Node.js LTS and npm. Check with `node --version` and `npm --version`. If either is missing, install Node.js LTS from [nodejs.org](https://nodejs.org/en/download/) and reopen PowerShell.
4. In File Explorer, open the extracted folder with the three reference files and this guide. Type `powershell` into the Explorer address bar and press Enter to open a terminal in that folder. Run `claude`.
5. Paste the text below into the Claude Code session.

   > Read START_HERE.md, CLAUDE_CODE_BUILD_SPEC.md, Website_and_Ecommerce_QA_Script.txt and QA_Workspace_Design.html in this folder. Build the Windows desktop app exactly as described in the specification. Implement and verify every phase you can in this session. Use the original QA script as the runtime instruction set and the HTML as the UI reference. Keep credentials out of source files and chat. Use fixtures for test runs until I supply credentials through the app settings. Provide a development launch command and produce a Windows installer if the environment supports packaging. Report verification evidence and any remaining real-service checks separately. A prototype or mock-only build is an intermediate result.

## 2. Connect the app after Claude Code produces a runnable build

1. **Claude API.** Use your team's authorized [Claude Console](https://platform.claude.com/) account or workspace. Set up API billing and create a project API key. This is separate from signing in to Claude Code and from a Claude subscription. Enter the key in **Settings → Claude** in the QA app. Select an available vision-capable model and click **Test connection**. Avoid putting keys in the ZIP, chat, code, or browser environment. Check usage after the pilot and decide who owns API billing before distributing the installer.
2. **Figma.** Use a Figma account that can view the approved design and post comments on a designated test file. Where your organization permits personal access tokens, open **Settings → Security → Personal access tokens** and generate a scoped token with `file_content:read`, `file_comments:write`, and `file_comments:read` for checking existing posts. Enter it under **Settings → Figma** and verify the connection using the test file. Each teammate should use their own authorized token. If your organization blocks these tokens, have Claude Code implement approved OAuth or use manual posting until it is set up. Source: [Figma token setup](https://developers.figma.com/docs/rest-api/personal-access-tokens/) and [Figma scopes](https://developers.figma.com/docs/rest-api/scopes/).
3. **Preview.** Choose an authorized staging or demo store and a matching Figma file. Have one in-stock product and one unavailable variant ready. If the preview asks for sign-in, use the app's visible browser session to sign in yourself. Begin with a journey that stops at cart so no order or payment is created.

## 3. Verify the workflow before sharing it

| Test | What success looks like |
|---|---|
| Specific Scope → Homepage | The app audits design, content, links and controls on the homepage, checks destinations, and records coverage. |
| Specific Scope → Homepage → Product → Cart | The journey checklist shows real scenario outcomes, with evidence that the correct variant and quantity reached the cart. |
| Progress | Stage, elapsed time and completed scenario count update from actual work. A blocked or canceled scenario is visible in the final coverage. |
| Review QA Results | Both frames with findings and frames without findings appear. A functional finding can use website-only or multi-step evidence. Clicking a pin opens its finding. |
| Edit and export | Edit a note and its reproduction steps. Download the Word report and confirm both edits, screenshots, findings and the journey checklist appear. |
| Figma test | Confirm one selected comment in the test file without tagging. Check its wording and frame placement. Reopen the screen and verify that a second click cannot post the same note accidentally. |
| All Scope | Start an All Scope run on a small site. Confirm it discovers several pages and more than one customer journey without a manually entered checklist. Inspect blocked or unverified results. |
| Installer | Install on a second Windows machine. Launch, connect with authorized keys and execute a real run. The recipient needs the QA installer, network access and their authorized credentials. |

If the pilot misses a scenario or the installer fails, give Claude Code the case, steps, expected result and observed error. Ask it to fix and rerun that acceptance case. For example: “Editing QA-003 in Review QA Results changes the screen but the Word report still has the old wording. Fix the saved finding data flow and verify the exported report.”

## 4. Distribute and use

Share the tested installer and the setup section of this guide. Keep the same API billing owner or provision separate team-approved credentials as appropriate. Each user opens the app, connects Claude and Figma once, then enters the preview, design and scope for each audit. Export the report before clearing the current run. The program is ready when the real preview, Word export and approved Figma post pass on the installed build. If automatic native Figma tagging has yet to be verified, use Figma itself to add the mention after posting.
